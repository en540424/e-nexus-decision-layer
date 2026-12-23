/**
 * 家の外の控え：T7 の大事な物 → Dropbox の控え専用の場所（2026-12-23・2026-12-22 Human 決定・docs/offsite-backup.md）。依存ゼロ。
 *
 * - 一方通行：T7 で消えた・名前が変わった物も控えに残す（消す道が client に無い）。変わった物は新しい版を上げる（前の版は Dropbox の履歴 30 日・ハードディスクの「以前の版」）
 * - 1 件ずつ memory に読み、**調べたその bytes を**そのまま上げる（調べた後にすり替わらない・Mac 本体に写しを作らない）
 * - 名前 → 種類 → 中身の順に関所（scan.mjs）。判定は大きさと更新時刻が同じ間だけ覚えて使い回す
 * - 控えの合計の上限（limit_gib）を超える物は上げない。warn_percent で「近い」。アカウントの空きが account_reserve_gib を割る時も上げない
 * - 一度に多くの物が書き換わった時（壊れた・暗号化された疑い）は、書き換えだけ止めて知らせる（新しい物は上げる）。Human が確かめたら --accept-changes
 * - 時刻（until）を過ぎたら新しい物に手をつけない（続きは次の夜）
 */
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contentHash } from '../dropbox/content-hash.mjs';
import { takeLock } from '../inbox/dropbox-inbox.mjs';
import { GIB, loadT7Layout, nfc, t7Accessible, t7Mounted } from '../t7/t7.mjs';
import { OFFSITE_ROOT } from './client.mjs';
import { SCAN_VERSION, contentProblem, nameProblem } from './scan.mjs';

export const OFFSITE_POLICY_FILE = fileURLToPath(new URL('../../../policies/storage/offsite-backup.json', import.meta.url));
const SKIP = /^(\._.*|\.ds_store|thumbs\.db|desktop\.ini|icon\r?)$/i;
const key = (p) => nfc(p).toLowerCase();
const sleepMs = (ms) => new Promise((r) => { setTimeout(r, ms); });

export function loadOffsitePolicy(file = OFFSITE_POLICY_FILE) {
  const p = JSON.parse(readFileSync(file, 'utf8'));
  const bad = (m) => { throw Object.assign(new Error(`offsite policy: ${m}`), { code: 'offsite_policy_invalid' }); };
  if (p.schema !== 'enexus-offsite-backup-v1' || p.root !== OFFSITE_ROOT) bad('schema/root');
  for (const k of ['limit_gib', 'warn_percent', 'account_reserve_gib', 'max_file_mib', 'max_bytes_per_sec']) if (!(Number.isFinite(p[k]) && p[k] > 0)) bad(k);
  if (p.max_file_mib > 200) bad('max_file_mib');
  if (!(p.hold_updates?.min >= 1 && p.hold_updates?.percent >= 1)) bad('hold_updates');
  if (!Array.isArray(p.sources) || !p.sources.length) bad('sources');
  const okPath = (s) => typeof s === 'string' && s === nfc(s) && s.split('/').every((x) => x && !x.startsWith('.') && x.trim() === x);
  for (const s of p.sources) if (!okPath(s.from) || !okPath(s.to) || !p.brands.includes(s.to.split('/')[0]) || typeof s.what !== 'string') bad(`sources ${s.from}`);
  for (const a of p.sources) for (const b of p.sources) if (a !== b && (`${b.from}/`.startsWith(`${a.from}/`) || `${b.to}/`.startsWith(`${a.to}/`))) bad('sources overlap');
  if (!p.kinds || Object.values(p.kinds).some((l) => !Array.isArray(l) || l.some((x) => !/^[a-z0-9]{1,8}$/.test(x)))) bad('kinds');
  return p;
}

const readJson = (p, d) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return d; } };
function writeJson(p, v) { const t = `${p}.${process.pid}.tmp`; writeFileSync(t, `${JSON.stringify(v)}\n`, { mode: 0o600 }); renameSync(t, p); }

/** T7 の決めた場所の file を順に。{ rel（T7 の中・生の名前）, dest（Dropbox の path・NFC）, st }。読めないフォルダは errors へ */
function* walk(root, policy, errors) {
  for (const s of policy.sources) {
    // 途中の段も生の名前で解く（T7 は NFD を返す）・symlink は通らない
    let dir = root; let ok = true;
    for (const seg of s.from.split('/')) {
      let hit;
      try { hit = readdirSync(dir).filter((n) => nfc(n) === seg); } catch { ok = false; errors.push('read_dir'); break; }
      if (hit.length !== 1) { ok = false; break; } // まだ無い場所は飛ばす
      dir = path.join(dir, hit[0]);
      if (!lstatSync(dir).isDirectory()) { ok = false; break; }
    }
    if (!ok) continue;
    const stack = [[dir, s.to]];
    while (stack.length) {
      const [d, to] = stack.pop();
      let ents;
      try { ents = readdirSync(d, { withFileTypes: true }); } catch { errors.push('read_dir'); continue; }
      for (const e of ents) {
        if (e.isSymbolicLink() || SKIP.test(e.name)) continue;
        const full = path.join(d, e.name); const dest = `${to}/${nfc(e.name)}`;
        if (e.isDirectory()) { stack.push([full, dest]); continue; }
        if (!e.isFile()) continue;
        let st; try { st = lstatSync(full); } catch { errors.push('stat'); continue; }
        yield { full, dest, st };
      }
    }
  }
}

/**
 * 1 回の控え。dbx：createOffsiteClient・root：T7・state：Mac の状態の folder（記録だけ・中身は置かない）。
 * 返り値（status.json にも書く）：{ status, uploaded, updated, unchanged, excluded: {理由: 数}, held_updates, only_in_backup, total_gib, limit_gib, percent, near_limit, errors }
 */
export async function runOffsite({ dbx, root = loadT7Layout().volume, state, policy = loadOffsitePolicy(), now = Date.now(), until = Infinity, clock = Date.now, acceptChanges = false, mounted = (r) => t7Mounted(r) && t7Accessible(r), problem = contentProblem, sleep = sleepMs, log = () => {} }) {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const release = takeLock(path.join(state, 'lock'), { now });
  if (!release) return { status: 'locked' };
  const r = { status: 'done', uploaded: 0, updated: 0, unchanged: 0, bytes: 0, excluded: {}, held_updates: 0, only_in_backup: 0, errors: [] };
  const finish = () => {
    r.errors = [...new Set(r.errors)].slice(0, 10);
    if (r.status === 'done' && r.errors.length) r.status = 'done_with_errors';
    writeJson(path.join(state, 'status.json'), { component: 'offsite', at: new Date(now).toISOString(), finished_at: new Date(clock()).toISOString(), ...r });
    return r;
  };
  try {
    if (!mounted(root)) { r.status = 'no_t7'; return finish(); }
    const retry = async (fn) => {
      for (let i = 0; ; i += 1) {
        try { return await fn(); } catch (e) { if (!e?.retryable || i >= 3) throw e; await sleep(Math.min((e.retryAfter ?? 5 * 3 ** i) * 1000, 300_000)); }
      }
    };
    let remote;
    try { remote = await retry(() => dbx.listAll()); } catch (e) { r.status = 'failed'; r.errors.push(e?.code ?? 'list_failed'); return finish(); }
    const limit = policy.limit_gib * GIB;
    let total = [...remote.values()].reduce((n, f) => n + f.size, 0);
    let free = await dbx.accountFree();
    const account = () => { r.total_gib = Math.round((total / GIB) * 100) / 100; r.limit_gib = policy.limit_gib; r.percent = Math.round((total / limit) * 1000) / 10; r.near_limit = r.percent >= policy.warn_percent; if (free !== null) r.account_free_gib = Math.round(free / GIB); };
    account();
    const remoteCount = remote.size;
    const idxFile = path.join(state, 'index.json');
    const old = readJson(idxFile, {});
    const prev = old.v === SCAN_VERSION ? old.files ?? {} : {};
    const files = {}; const excluded = []; const seen = new Set(); const updates = [];
    let stopped = null; let fails = 0;
    const exclude = (f, code) => { r.excluded[code] = (r.excluded[code] ?? 0) + 1; excluded.push({ name: f.dest, why: code }); };
    const same = (f) => { const p = prev[f.dest]; return p && p.s === f.st.size && Math.abs(p.m - f.st.mtimeMs) < 2000 ? p : null; };
    /** 読む → 調べる → 上げる。返り値 false＝この回はここで止める */
    const put = async (f, isUpdate) => {
      const id = key(`${OFFSITE_ROOT}/${f.dest}`);
      let buf;
      try {
        buf = readFileSync(f.full);
        const after = lstatSync(f.full);
        if (after.size !== f.st.size || after.mtimeMs !== f.st.mtimeMs || buf.length !== f.st.size) { r.errors.push('changing'); return true; } // 書いている途中：次の夜に
      } catch { r.errors.push('read_failed'); return mounted(root); }
      let why; try { why = await problem(policy, f.dest, buf, { file: f.full }); } catch { why = 'cannot_check'; } // 1 つの変な file で夜の回を止めない（独立検品 H2）
      files[f.dest] = { s: f.st.size, m: f.st.mtimeMs, ...(why ? { x: why } : { h: contentHash(buf) }) };
      if (why) { exclude(f, why); return true; }
      const have = remote.get(id);
      if (have?.content_hash === files[f.dest].h) { r.unchanged += 1; return true; }
      if (have && !isUpdate) { updates.push(f); return true; }
      if (total + buf.length > limit) { stopped = 'over_limit'; return false; }
      if (free !== null && free - buf.length < policy.account_reserve_gib * GIB) { stopped = 'account_low'; return false; }
      try {
        const up = await retry(() => dbx.upload(`${OFFSITE_ROOT}/${f.dest}`, buf, { rev: have?.rev ?? null, mtimeMs: f.st.mtimeMs }));
        total += up.size - (have?.size ?? 0); if (free !== null) free -= up.size;
        remote.set(id, up);
        r[have ? 'updated' : 'uploaded'] += 1; r.bytes += up.size; fails = 0;
        log({ event: have ? 'updated' : 'uploaded', size: up.size });
      } catch (e) {
        if (['dropbox_path_malformed_path', 'dropbox_path_disallowed_name'].includes(e?.code)) { files[f.dest] = { s: f.st.size, m: f.st.mtimeMs, x: 'name_refused' }; exclude(f, 'name_refused'); return true; } // Dropbox が受けない名前：この file だけの事
        r.errors.push(e?.code ?? 'upload_failed');
        if (String(e?.code).startsWith('dropbox_path_conflict')) return true;
        fails += 1;
        if (['dropbox_auth', 'dropbox_missing_scope', 'dropbox_path_insufficient_space'].includes(e?.code) || fails >= 5) { stopped = 'upload_failing'; return false; }
      }
      return true;
    };
    for (const f of walk(root, policy, r.errors)) {
      const id = key(`${OFFSITE_ROOT}/${f.dest}`);
      if (seen.has(id)) { r.errors.push('same_name'); continue; } // 大文字小文字だけ違う名前（T7 では起きない）
      seen.add(id);
      const name = nameProblem(policy, f.dest, f.st.size);
      if (name) { exclude(f, name); continue; }
      const p = same(f);
      if (p) files[f.dest] = p;
      if (p?.x) { exclude(f, p.x); continue; }
      if (p?.h && remote.get(id)?.content_hash === p.h) { r.unchanged += 1; continue; }
      if (stopped) continue; // 止めた後も一覧だけは最後まで（控えだけに在る物を数え違えない）
      if (clock() > until) { stopped = 'until'; continue; }
      if (!(await put(f, false)) && !stopped) stopped = 't7_gone';
    }
    if (updates.length) {
      const max = Math.max(policy.hold_updates.min, Math.ceil(remoteCount * policy.hold_updates.percent / 100));
      if (updates.length > max && !acceptChanges) r.held_updates = updates.length;
      else for (const f of updates) { if (stopped) break; if (clock() > until) { stopped = 'until'; break; } if (!(await put(f, true)) && !stopped) stopped = 't7_gone'; }
    }
    const guide = key(`${OFFSITE_ROOT}/${GUIDE_NAME}`);
    if (!r.errors.includes('read_dir') && stopped !== 't7_gone') r.only_in_backup = [...remote.keys()].filter((k) => k !== guide && !seen.has(k)).length;
    account();
    if (r.held_updates) r.status = 'held_changes';
    if (stopped) r.status = `stopped_${stopped}`;
    writeJson(idxFile, { v: SCAN_VERSION, files });
    writeJson(path.join(state, 'excluded.json'), { at: new Date(now).toISOString(), files: excluded });
    return finish();
  } catch (e) {
    r.status = 'failed'; r.errors.push(typeof e?.code === 'string' ? e.code : 'failed');
    return finish();
  } finally { release(); }
}

/** 始める前に失敗した時も状況を残す（控えが取れていない事に気づけるように・独立検品 M1） */
export function writeFailedStatus(state, code, now = Date.now()) {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  writeJson(path.join(state, 'status.json'), { component: 'offsite', at: new Date(now).toISOString(), status: 'failed', errors: [code] });
}

export const GUIDE_NAME = 'はじめに読む.txt';
export const GUIDE_TEXT = [
  'ここは Mac mini が夜中に自動で書く「控え」専用の場所です（2026-12-23）。',
  '',
  '・ここには物を入れない・直さない・消さないでください（受付は、となりの「Mac mini受付」です）。',
  '・T7 で消した物も、ここには残ります。戻したい時は、ここから写して使ってください。',
  '・鍵・パスワードの入ったファイルと、動画などの重い物は入れていません。',
  '・Dropbox のアプリが入ったパソコンでは、このフォルダを「オンラインのみ」にしてください（パソコンの容量を使いません）。',
  '',
].join('\n');
/** 控えの場所の説明を 1 つ置く（無い時だけ） */
export async function setupOffsite(dbx) {
  try { await dbx.upload(`${OFFSITE_ROOT}/${GUIDE_NAME}`, Buffer.from(GUIDE_TEXT)); return { made: true }; } catch (e) { if (String(e?.code).startsWith('dropbox_path_conflict')) return { made: false }; throw e; }
}
