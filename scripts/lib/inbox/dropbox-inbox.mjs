/**
 * Dropbox の「Mac mini受付」を Mac mini が拾って T7 へ移す（2026-12-21・Human 決定・docs/t7-inbox.md）。依存ゼロ。
 *
 * 受付の場所：書きの app（App folder・Dropbox が /アプリ/EN-AI-Output/ の外を見せない）の中の /Mac mini受付/<E-STEP|E-NEXUS>/。
 *   スマホ・iPad・会社 PC・新しい PC のどれからでも、そこへ入れるだけ。業務フォルダには触れない（書きの app はそもそも見えない）
 * 1 件ずつ：
 *   1. T7 の作業場所（.enexus-t7/inbox-staging）へ流しながら取る（大きな file も memory に載せない）。取りながら sha256 と Dropbox の content_hash を計算
 *   2. 大きさと content_hash が Dropbox の版（list の rev）と同じか。違えば次の回で取り直す（3 回で「受付できなかった」）
 *   3. 中身の頭が拡張子と合うか（pdf・画像・zip 系・動画）。空の file・合わない file は「受付できなかった」
 *   4. T7 の <ブランド>/05_受付から来た物/<来た月>/ へ置く。同じ名前（NFC で同じ）が在れば上書きせず「受付できなかった」
 *   5. 置いた file を T7 から読み直して、大きさと content_hash がもう一度 Dropbox と同じかを確かめる
 *   6. 確かめた後だけ、その版（parent_rev）を受付から消す（Dropbox の「削除したファイル」に一時的に残る＝控えのハードディスクが来るまでの保険）
 * 拾えなかった物は受付の中の「受付できなかった」へ移し、横に「<名前>.理由.txt」を置き、状況（status.json）に出す（Duet の状況のまとめ）。
 * 重い物（DAY_MAX_BYTES より大きい）は夜中（NIGHT_HOURS）だけ取る（Mac mini の Windows・MT5 に響かせない）。
 * Dropbox に触る path は必ず /Mac mini受付/ の下（この file が強制）。消すのは「T7 で確かめた版の file」と「中が空のフォルダ」だけ。
 */
import { appendFileSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { GIB, T7Error, findChild, freeBytes, fsyncFile, hashFile, jstParts, loadT7Layout, nfc, placeExclusive, removeQuiet, resolveDir, safeFileName, t7Accessible, t7Mounted, tempName, workDir } from '../t7/t7.mjs';

export const INBOX_ROOT = '/Mac mini受付';
export const FAILED_DIR = '受付できなかった';
export const INBOX_BRANDS = Object.freeze({ 'e-step': 'E-STEP', 'e-nexus': 'E-NEXUS' });
export const MAX_BYTES = 20 * GIB;
export const DAY_MAX_BYTES = 300 * 1024 ** 2;
export const T7_RESERVE_BYTES = 20 * GIB;
export const NIGHT_HOURS = Object.freeze([1, 2, 3, 4]); // 日本時間 1:00〜4:59
export const MAX_ATTEMPTS = 3;
const SYSTEM_NAMES = /^(\.ds_store|thumbs\.db|desktop\.ini|\._.*|icon\r?)$/i;

export class InboxError extends Error {
  constructor(code) { super(code); this.code = code; }
}

/** Dropbox の path が受付の下か（NFC・大文字小文字は Dropbox と同じく畳む）。外なら投げる */
export function assertInboxPath(p) {
  const n = nfc(p);
  if (typeof p !== 'string' || n.includes('\0') || n.split('/').some((s) => s === '.' || s === '..')) throw new InboxError('inbox_path_outside');
  if (!n.toLowerCase().startsWith(`${INBOX_ROOT.toLowerCase()}/`) && n.toLowerCase() !== INBOX_ROOT.toLowerCase()) throw new InboxError('inbox_path_outside');
  return p; // 確かめは NFC で、Dropbox へは生の形で渡す（独立検品 S7）
}

const REASONS = Object.freeze({
  too_large: ['大きすぎる（20GB より大きい）', '分けて入れ直すか、T7 へ直接入れてください'],
  empty: ['空のファイル（0 バイト）', '元のファイルを確かめて入れ直してください'],
  broken: ['中身がファイルの種類（拡張子）と合わない＝壊れているか、拡張子が違う', '元のファイルが開けるか確かめて入れ直してください'],
  download_mismatch: ['何回取り直しても Dropbox の中身と同じにならなかった', 'もう一度入れ直してください。続く時は Claude Code に調べてもらう'],
  same_name: ['T7 の同じ場所（今月のフォルダ）に同じ名前の物がもうある', '名前を変えて入れ直してください（上書きはしません）'],
  same_name_same_content: ['T7 の同じ場所に同じ名前・同じ中身の物がもうある（もう受け付け済み）', 'このファイルは消してかまいません'],
  bad_name: ['名前を T7 で使える形にできなかった', '名前を変えて入れ直してください'],
  system_file: ['機械が作る小さなファイル（.DS_Store など）', '消してかまいません'],
  changed_during: ['受け付けている間に受付の中身が変わった', 'T7 に入った版は残っています。新しい版は名前を変えて入れ直してください'],
  t7_error: ['T7 に置けなかった', 'T7 がつながっているか確かめてください'],
});
export const reasonText = (code) => REASONS[code] ?? ['受け付けられなかった', 'もう一度入れ直してください'];

/** 中身の頭が拡張子と合うか（知らない拡張子は合うとみなす）。head：先頭 16 byte 以上 */
export function looksBroken(name, head, size) {
  if (size === 0) return 'empty';
  const ext = path.extname(name).slice(1).toLowerCase();
  const asc = (a, b) => head.subarray(a, b).toString('latin1');
  const is = (arr) => arr.every((v, i) => head[i] === v);
  const checks = {
    pdf: () => head.subarray(0, 1024).toString('latin1').includes('%PDF-'),
    png: () => is([0x89, 0x50, 0x4e, 0x47]),
    jpg: () => is([0xff, 0xd8, 0xff]), jpeg: () => is([0xff, 0xd8, 0xff]),
    gif: () => asc(0, 4) === 'GIF8',
    zip: () => is([0x50, 0x4b]), docx: () => is([0x50, 0x4b]), xlsx: () => is([0x50, 0x4b]), pptx: () => is([0x50, 0x4b]),
    mp4: () => ['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(asc(4, 8)),
    mov: () => ['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(asc(4, 8)),
    m4a: () => asc(4, 8) === 'ftyp', heic: () => asc(4, 8) === 'ftyp',
  };
  if (!checks[ext]) return null;
  if (head.length < 8) return 'broken';
  return checks[ext]() ? null : 'broken';
}

/** 状態の保存先（Mac の local・GitHub の暗号化の控えの対象の mac-runtime-state の下） */
export function stateDir(base) { mkdirSync(base, { recursive: true, mode: 0o700 }); return base; }
function readJson(p, dflt) { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return dflt; } }
function writeJsonAtomic(p, v) { const t = `${p}.${process.pid}.tmp`; writeFileSync(t, `${JSON.stringify(v, null, 1)}\n`, { mode: 0o600 }); renameSync(t, p); }

export const LOCK_MAX_AGE_MS = 6 * 3_600_000;
/** 1 つだけ動く（pid の lock）。pid が無い・正しくない・死んでいる・6 時間より古い lock は取り直す（空の lock で永久に止まらない・独立検品 S3） */
export function takeLock(file, { now = Date.now() } = {}) {
  for (let i = 0; i < 2; i += 1) {
    try { const fd = openSync(file, 'wx', 0o600); writeSync(fd, `${process.pid} ${now}`); closeSync(fd); return () => removeQuiet(file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    let pid = 0; let at = 0;
    try { [pid, at] = readFileSync(file, 'utf8').trim().split(/\s+/).map(Number); } catch { /* 読めない＝古い */ }
    let alive = false;
    if (Number.isInteger(pid) && pid > 1 && Number.isFinite(at) && now - at < LOCK_MAX_AGE_MS) {
      try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
    }
    if (alive) return null;
    removeQuiet(file);
  }
  return null;
}

/** 作業場所の古い一時 file（24 時間より前・強制終了の残り）を片づける。自分の作業場所の .part だけ */
function sweepStaging(dir, now) {
  let names = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (!n.endsWith('.part')) continue;
    try { const st = lstatSync(path.join(dir, n)); if (st.isFile() && now - st.mtimeMs > 24 * 3_600_000) removeQuiet(path.join(dir, n)); } catch { /* 無い */ }
  }
}

/** Dropbox から 1 file を T7 の一時 file へ流し込む。返り値 { size, content_hash, sha256, head } */
async function streamToFile(dbx, dropPath, tmp) {
  const BLOCK = 4 * 1024 * 1024;
  const sha = createHash('sha256');
  const outer = createHash('sha256');
  let blk = createHash('sha256');
  let inBlk = 0; let size = 0;
  const headParts = [];
  let headLen = 0;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    for await (const chunk of dbx.downloadStream(dropPath)) {
      if (headLen < 1024) { headParts.push(chunk.subarray(0, 1024 - headLen)); headLen += Math.min(chunk.length, 1024 - headLen); }
      sha.update(chunk);
      let off = 0;
      while (off < chunk.length) {
        const take = Math.min(BLOCK - inBlk, chunk.length - off);
        blk.update(chunk.subarray(off, off + take));
        inBlk += take; off += take;
        if (inBlk === BLOCK) { outer.update(blk.digest()); blk = createHash('sha256'); inBlk = 0; }
      }
      let w = 0;
      while (w < chunk.length) w += writeSync(fd, chunk, w, chunk.length - w);
      size += chunk.length;
      if (size > MAX_BYTES) throw new InboxError('too_large');
    }
    fsyncSync(fd);
  } finally { closeSync(fd); }
  if (inBlk > 0) outer.update(blk.digest()); // 空の file は塊なし＝sha256('')（Dropbox の定義・content-hash.mjs と同じ）
  return { size, content_hash: outer.digest('hex'), sha256: sha.digest('hex'), head: Buffer.concat(headParts) };
}

/**
 * 1 回の見回り。deps：{ dbx（受付の client）, root（T7）, state（Mac の状態の folder）, now, layout, dryRun }
 * 返り値は status（status.json にも書く）
 */
export async function runInboxCycle({ dbx, root, state, now = Date.now(), layout = loadT7Layout(), dryRun = false, log = () => {}, mounted = (r) => t7Mounted(r) && t7Accessible(r) }) {
  stateDir(state);
  const release = takeLock(path.join(state, 'lock'), { now });
  if (!release) return { skipped: 'locked' };
  const candFile = path.join(state, 'folder-candidates.json');
  const prevCandidates = new Set(readJson(candFile, []));
  const nextCandidates = [];
  const attemptsFile = path.join(state, 'attempts.json');
  const attempts = readJson(attemptsFile, {});
  const { month, day, hour } = jstParts(now);
  const night = NIGHT_HOURS.includes(hour);
  const status = { at: new Date(now).toISOString(), t7: { mounted: mounted(root) }, brands: {} };
  try {
    if (status.t7.mounted) { status.t7.free_gib = Math.round((freeBytes(root) / GIB) * 10) / 10; if (!dryRun) sweepStaging(path.join(root, layout.program_dir, 'inbox-staging'), now); }
    for (const [brand, label] of Object.entries(INBOX_BRANDS)) {
      const bs = { waiting: 0, waiting_night: 0, waiting_t7: 0, received: 0, failed_now: 0, failed: [], errors: [] };
      status.brands[brand] = bs;
      const inbox = `${INBOX_ROOT}/${label}`;
      const failedDir = `${inbox}/${FAILED_DIR}`;
      let entries;
      try { entries = await dbx.listAll(inbox); } catch (e) { bs.errors.push(e.code ?? 'list_failed'); continue; }
      const inFailed = (p) => nfc(p).toLowerCase().startsWith(`${nfc(failedDir).toLowerCase()}/`) || nfc(p).toLowerCase() === nfc(failedDir).toLowerCase();
      // 受付できなかった物の一覧（名前と理由は .理由.txt があるか＝名前だけ出す）
      const failedFiles = entries.filter((e) => e.tag === 'file' && inFailed(e.path) && !e.name.endsWith('.理由.txt'));
      bs.failed = failedFiles.slice(0, 10).map((e) => e.name);
      bs.failed_total = failedFiles.length;
      const files = entries.filter((e) => e.tag === 'file' && !inFailed(e.path)).sort((a, b) => String(a.server_modified).localeCompare(String(b.server_modified)));
      const brandDir = layout.brands[brand].dir;
      const emptied = new Set(); // この回で中の物を受け付けたフォルダ（とその親）。消してよい空のフォルダはこの中だけ
      for (const f of files) {
        const rel = nfc(f.path).slice(nfc(inbox).length + 1); // 受付の中の相対（フォルダごと入れた時の並びを残す）
        const key = `${f.path}#${f.rev}`;
        const fail = async (code, detail = {}) => {
          bs.failed_now += 1;
          if (dryRun) return;
          const [why, next] = reasonText(code);
          const moved = await dbx.move(f.path, `${failedDir}/${f.name}`);
          appendFileSync(path.join(state, 'failed.jsonl'), `${JSON.stringify({ at: new Date(now).toISOString(), brand, name: f.name, size: f.size, code, ...detail })}\n`, { mode: 0o600 });
          const t = jstParts(now);
          const note = `受付できなかった理由：${why}\n元の名前：${f.name}\n日時：${t.day} ${t.hm.slice(0, 2)}:${t.hm.slice(2)}（日本時間）\nどうすればよいか：${next}\n`;
          await dbx.uploadText(`${failedDir}/${moved.name}.理由.txt`, note);
          delete attempts[key];
          log({ brand, event: 'failed', code });
        };
        try {
          if (SYSTEM_NAMES.test(f.name)) { await fail('system_file'); continue; }
          if (f.size > MAX_BYTES) { await fail('too_large'); continue; }
          if (f.size === 0) { await fail('empty'); continue; }
          if (!status.t7.mounted) { bs.waiting_t7 += 1; continue; }
          if (f.size > DAY_MAX_BYTES && !night) { bs.waiting_night += 1; continue; }
          if ((freeBytes(root) ?? 0) - f.size < T7_RESERVE_BYTES) { bs.waiting_t7 += 1; bs.errors.push('t7_full'); continue; }
          const segs = rel.split('/').map((s) => safeFileName(s));
          if (segs.some((s) => !s)) { await fail('bad_name'); continue; }
          const name = segs.pop();
          if (dryRun) continue;
          if (!mounted(root)) { bs.waiting_t7 += 1; continue; } // 長い取り込みの間に T7 が外れた（1 件ずつ見直す・独立検品 S8）
          // 置き場所（無ければ作る：<ブランド>/05_受付から来た物/<来た月>/<受付の中のフォルダ>）
          const destDir = resolveDir(root, [...brandDir.split('/'), layout.roles.inbox, month, ...segs], { create: true });
          const clash = findChild(destDir, name);
          if (clash.ambiguous || clash.name) {
            let same = false;
            if (clash.name) { try { const h = await hashFile(clash.full); same = h.size === f.size && h.content_hash === f.content_hash; } catch { /* 読めない */ } }
            await fail(same ? 'same_name_same_content' : 'same_name');
            continue;
          }
          const tmp = path.join(workDir(root, layout, 'inbox-staging'), tempName());
          let got;
          try {
            got = await streamToFile(dbx, f.path, tmp);
          } catch (e) {
            removeQuiet(tmp);
            if (e.code === 'too_large') { await fail('too_large'); continue; }
            throw e;
          }
          if (got.size !== f.size || got.content_hash !== f.content_hash) {
            removeQuiet(tmp);
            attempts[key] = (attempts[key] ?? 0) + 1;
            if (attempts[key] >= MAX_ATTEMPTS) await fail('download_mismatch');
            continue;
          }
          const broken = looksBroken(name, got.head, got.size);
          if (broken) { removeQuiet(tmp); await fail(broken); continue; }
          let dest;
          try { dest = placeExclusive(tmp, destDir, name); } catch (e) {
            removeQuiet(tmp);
            if (e instanceof T7Error && e.code === 'exists') { await fail('same_name'); continue; }
            throw e;
          }
          fsyncFile(dest);
          const back = await hashFile(dest); // T7 から読み直して照合
          if (back.size !== f.size || back.content_hash !== f.content_hash || back.sha256 !== got.sha256) {
            // T7 に正しく入らなかった：受付から消さない。置いた物は名前に印を付けて残す（消さない）
            renameSync(dest, `${dest}.照合NG-${Date.now()}`);
            bs.errors.push('t7_verify_failed');
            continue;
          }
          const record = { at: new Date(now).toISOString(), brand, name: f.name, t7: path.relative(root, dest).split(path.sep).map(nfc).join('/'), size: back.size, sha256: back.sha256, content_hash: back.content_hash, rev: f.rev };
          appendFileSync(path.join(state, 'received.jsonl'), `${JSON.stringify(record)}\n`, { mode: 0o600 });
          appendFileSync(path.join(workDir(root, layout, 'records'), 'inbox-received.jsonl'), `${JSON.stringify(record)}\n`);
          if (!mounted(root)) { bs.errors.push('t7_gone_before_delete'); continue; } // 消す直前にもう一度
          try {
            await dbx.deleteRev(f.path, f.rev);
          } catch (e) {
            // 消せない：今の版を見直す。もう無い＝よい。版が変わった＝受付の間に入れ直された（新しい版は消さずに受付できなかったへ）
            const nowMeta = await dbx.metadata(f.path).catch((m) => (String(m.code ?? '').includes('not_found') ? null : Promise.reject(m)));
            if (nowMeta && nowMeta.rev !== f.rev) { await fail('changed_during', { kept_on_t7: true }); continue; }
            if (nowMeta) throw e;
          }
          delete attempts[key];
          bs.received += 1;
          for (let d = path.posix.dirname(nfc(f.path)); d.toLowerCase().startsWith(`${nfc(inbox).toLowerCase()}/`); d = path.posix.dirname(d)) emptied.add(d.toLowerCase());
          log({ brand, event: 'received', size: back.size });
        } catch (e) {
          // 名前・置き場所の形が T7 で使えない（何回やっても同じ）＝受付できなかったへ（毎回取り直さない・独立検品 S4）
          if (e instanceof T7Error && ['t7_name_invalid', 't7_name_ambiguous', 't7_not_dir'].includes(e.code)) {
            try { await fail(e.code === 't7_name_invalid' ? 'bad_name' : 'same_name'); continue; } catch (e2) { bs.errors.push(e2?.code ?? 'failed'); continue; }
          }
          bs.errors.push(e?.code ?? 'failed');
          log({ brand, event: 'error', code: e?.code ?? 'failed' });
        }
      }
      // この回で受け付けて空になったフォルダ（受付できなかった以外）を消す。直前にもう一度一覧を取り、file が 1 つも無い時だけ（人が作ったばかりの空のフォルダは消さない）
      if (!dryRun) {
        try {
          const after = await dbx.listAll(inbox);
          const folders = after.filter((e) => e.tag === 'folder' && !inFailed(e.path) && emptied.has(nfc(e.path).toLowerCase()))
            .sort((a, b) => b.path.length - a.path.length);
          // 空のフォルダは 2 回続けて空の時だけ消す（スマホがフォルダの中を上げている途中で消さない・独立検品 S6）。1 回目は候補に残す
          const all = after.filter((e) => e.tag === 'folder' && !inFailed(e.path) && nfc(e.path).toLowerCase() !== nfc(inbox).toLowerCase());
          for (const d of [...folders, ...all.filter((e) => prevCandidates.has(nfc(e.path).toLowerCase()) && !folders.includes(e))].sort((a, b) => b.path.length - a.path.length)) {
            const key = nfc(d.path).toLowerCase();
            const under = after.filter((e) => e.tag === 'file' && nfc(e.path).toLowerCase().startsWith(`${key}/`));
            if (under.length) continue;
            if (!prevCandidates.has(key)) { nextCandidates.push(key); continue; }
            const again = await dbx.listAll(d.path);
            if (again.some((e) => e.tag === 'file')) continue;
            await dbx.deleteFolderIfEmpty(d.path);
          }
          bs.waiting = after.filter((e) => e.tag === 'file' && !inFailed(e.path)).length; // まだ受付に残っている物（夜を待つ・T7 待ちを含む）
          const failedAfter = after.filter((e) => e.tag === 'file' && inFailed(e.path) && !e.name.endsWith('.理由.txt'));
          bs.failed = failedAfter.slice(0, 10).map((e) => e.name);
          bs.failed_total = failedAfter.length;
        } catch (e) { bs.errors.push(e?.code ?? 'cleanup_failed'); }
      } else bs.waiting = files.length;
    }
    // 今日受け付けた数
    status.received_today = 0;
    try { status.received_today = readFileSync(path.join(state, 'received.jsonl'), 'utf8').split('\n').filter((l) => l && JSON.parse(l).at && jstParts(Date.parse(JSON.parse(l).at)).day === day).length; } catch { /* 無い */ }
    status.night = night;
    if (!dryRun) { writeJsonAtomic(attemptsFile, attempts); writeJsonAtomic(candFile, nextCandidates); writeJsonAtomic(path.join(state, 'status.json'), status); }
    return status;
  } finally { release(); }
}

/** Duet の状況のまとめに出す形（status.query）。古い・無い時はそう言う */
export function inboxSummary(state, now = Date.now()) {
  const s = readJson(path.join(state, 'status.json'), null);
  if (!s) return { available: false };
  const age = Math.round((now - Date.parse(s.at)) / 60_000);
  const out = { available: true, age_min: age, t7_mounted: s.t7?.mounted === true, received_today: s.received_today ?? 0, brands: {} };
  for (const [b, v] of Object.entries(s.brands ?? {})) {
    out.brands[b] = { waiting: v.waiting ?? 0, waiting_night: v.waiting_night ?? 0, waiting_t7: v.waiting_t7 ?? 0, failed_total: v.failed_total ?? 0, failed: (v.failed ?? []).slice(0, 10), errors: [...new Set(v.errors ?? [])].slice(0, 5) };
  }
  out.how_to_read = 'waiting = still in the Dropbox inbox (not accepted yet; big files wait for the night 1-5 JST). failed = moved to 受付できなかった with a .理由.txt note: tell the human the names. Empty inbox = everything was accepted onto T7.';
  return out;
}

/** 受付のフォルダを作る（無い物だけ）。使い方の短い file を /Mac mini受付/ の直下に（無い時だけ） */
export async function setupInbox(dbx) {
  const made = [];
  for (const p of [INBOX_ROOT, ...Object.values(INBOX_BRANDS).flatMap((l) => [`${INBOX_ROOT}/${l}`, `${INBOX_ROOT}/${l}/${FAILED_DIR}`])]) {
    if (await dbx.ensureFolder(p)) made.push(p);
  }
  const guide = [
    'Mac mini受付のつかい方',
    '',
    '・E-STEP の物は「E-STEP」へ、E-NEXUS の物は「E-NEXUS」へ入れるだけ。',
    '・数分で Mac mini が拾って T7 へ移し、受付から消します（大きい物〈300MB より大きい〉は夜中 1〜5 時に）。',
    '・受付が空なら受け付け済み。物が残っていたら、まだ受け付けられていません。',
    '・拾えなかった物は「受付できなかった」に移り、横に「〇〇.理由.txt」が付きます。',
    '・同じ名前の物は上書きしません（受付できなかったに回ります）。',
  ].join('\n');
  if (await dbx.uploadTextIfAbsent(`${INBOX_ROOT}/つかい方.txt`, `${guide}\n`)) made.push(`${INBOX_ROOT}/つかい方.txt`);
  return { made };
}

/**
 * 受付だけに触る Dropbox の client（書きの app＝App folder の資格情報）。全部の path を assertInboxPath で確かめてから呼ぶ。
 * credentials：{ appKey, refreshToken }
 */
export function createInboxClient({ credentials, fetchImpl = fetch, api = 'https://api.dropboxapi.com', content = 'https://content.dropboxapi.com', timeoutMs = 60_000 }) {
  if (!credentials?.appKey || !credentials?.refreshToken) throw new InboxError('not_configured');
  const hj = (o) => JSON.stringify(o).replace(/[\u007f-\uFFFF]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  let token = null; let until = 0;
  const errCode = (status, j) => {
    const parts = typeof j?.error_summary === 'string' ? j.error_summary.split('/').map((x) => x.replace(/[^a-z_]/g, '')).filter(Boolean) : [];
    if (status === 401) return 'dropbox_auth';
    if (status === 409) return `dropbox_${parts.slice(0, 2).join('_') || 'conflict'}`.slice(0, 48);
    if (status === 429) return 'dropbox_rate_limited';
    if (status >= 500) return 'dropbox_unavailable';
    return 'dropbox_bad_request';
  };
  const timed = async (url, init) => {
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), timeoutMs);
    try { return await fetchImpl(url, { ...init, signal: ac.signal }); } catch { throw new InboxError('dropbox_network'); } finally { clearTimeout(t); }
  };
  async function access() {
    if (token && Date.now() < until) return token;
    const r = await timed(`${api}/oauth2/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: credentials.refreshToken, client_id: credentials.appKey }) });
    const j = await r.json().catch(() => null);
    if (!r.ok || typeof j?.access_token !== 'string') throw new InboxError('dropbox_auth');
    token = j.access_token; until = Date.now() + Math.max(60, Number(j.expires_in) || 3600) * 1000 - 120_000;
    return token;
  }
  async function rpc(endpoint, args) {
    const r = await timed(`${api}/2/${endpoint}`, { method: 'POST', headers: { authorization: `Bearer ${await access()}`, 'content-type': 'application/json' }, body: JSON.stringify(args) });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new InboxError(errCode(r.status, j));
    return j;
  }
  // API へ渡す path は Dropbox が返した生の形のまま（NFD の名前を NFC に書き換えて not_found にしない・独立検品 S7）。比べる時だけ呼び出し側が NFC にそろえる
  const meta = (e) => ({ tag: e['.tag'], name: e.name, path: e.path_display, ...(e['.tag'] === 'file' ? { size: e.size, rev: e.rev, server_modified: e.server_modified, content_hash: e.content_hash } : {}) });
  async function upload(p, text, mode) {
    const r = await timed(`${content}/2/files/upload`, { method: 'POST', headers: { authorization: `Bearer ${await access()}`, 'content-type': 'application/octet-stream', 'dropbox-api-arg': hj({ path: p, mode: { '.tag': 'add' }, autorename: mode === 'autorename', mute: true, strict_conflict: true }) }, body: Buffer.from(text, 'utf8') });
    const j = await r.json().catch(() => null);
    if (!r.ok) throw new InboxError(errCode(r.status, j));
    return meta({ ...j, '.tag': 'file' });
  }
  return Object.freeze({
    async listAll(p) {
      const path_ = assertInboxPath(p);
      const out = [];
      let j = await rpc('files/list_folder', { path: path_, recursive: true, include_deleted: false, limit: 2000 });
      for (let pages = 0; pages < 50; pages += 1) {
        out.push(...(j.entries ?? []).map(meta));
        if (!j.has_more) return out;
        j = await rpc('files/list_folder/continue', { cursor: j.cursor });
      }
      throw new InboxError('inbox_too_many');
    },
    async *downloadStream(p) {
      const path_ = assertInboxPath(p);
      const ac = new AbortController();
      let idle = setTimeout(() => ac.abort(), timeoutMs);
      let r;
      try { r = await fetchImpl(`${content}/2/files/download`, { method: 'POST', headers: { authorization: `Bearer ${await access()}`, 'dropbox-api-arg': hj({ path: path_ }) }, signal: ac.signal }); } catch { clearTimeout(idle); throw new InboxError('dropbox_network'); }
      if (!r.ok) { clearTimeout(idle); const j = await r.json().catch(() => null); throw new InboxError(errCode(r.status, j)); }
      try {
        for await (const chunk of r.body) {
          clearTimeout(idle); idle = setTimeout(() => ac.abort(), timeoutMs); // 止まったら切る（全体ではなく、間が空いた時）
          yield Buffer.from(chunk);
        }
      } catch (e) { if (e instanceof InboxError) throw e; throw new InboxError('dropbox_network'); } finally { clearTimeout(idle); }
    },
    async metadata(p) {
      return meta(await rpc('files/get_metadata', { path: assertInboxPath(p) }));
    },
    async move(from, to) {
      const j = await rpc('files/move_v2', { from_path: assertInboxPath(from), to_path: assertInboxPath(to), autorename: true, allow_ownership_transfer: false });
      return meta(j.metadata);
    },
    /** その版の時だけ消す（受付の間に入れ直された新しい版は消さない） */
    async deleteRev(p, rev) {
      if (typeof rev !== 'string' || !rev) throw new InboxError('inbox_rev_missing');
      await rpc('files/delete_v2', { path: assertInboxPath(p), parent_rev: rev });
    },
    /** 中が空のフォルダだけ（受付の直下の E-STEP 等・受付できなかった・受付そのものは消さない） */
    async deleteFolderIfEmpty(p) {
      const n = assertInboxPath(p);
      const depth = n.split('/').length; // /Mac mini受付/E-STEP/<x> は 4
      if (depth < 4 || n.split('/')[3] === FAILED_DIR) throw new InboxError('inbox_folder_protected');
      const j = await rpc('files/list_folder', { path: n, recursive: true, include_deleted: false, limit: 10 });
      if ((j.entries ?? []).some((e) => e['.tag'] === 'file') || j.has_more) return false;
      await rpc('files/delete_v2', { path: n });
      return true;
    },
    async ensureFolder(p) {
      try { await rpc('files/create_folder_v2', { path: assertInboxPath(p), autorename: false }); return true; } catch (e) { if (String(e.code).startsWith('dropbox_path_conflict')) return false; throw e; }
    },
    async uploadText(p, text) { return upload(assertInboxPath(p), text, 'autorename'); },
    async uploadTextIfAbsent(p, text) {
      try { await upload(assertInboxPath(p), text, 'add'); return true; } catch (e) { if (String(e.code).startsWith('dropbox_path_conflict')) return false; throw e; }
    },
  });
}


/**
 * Task Hub（status.query の詳細・work.request の status・状態の写し）に出す形（2026-12-21）。config.inbox.state が無ければ出さない。
 * その業務の受付だけ名前（受付できなかった物の名前）を出し、他の業務は数だけ
 */
export function inboxView(config, business, now = Date.now()) {
  const st = config?.inbox?.state;
  if (typeof st !== 'string' || !st.startsWith('/')) return undefined;
  const s = inboxSummary(st, now);
  if (!s.available) return { available: false };
  const out = { available: true, age_min: s.age_min, t7_mounted: s.t7_mounted, received_today: s.received_today, brands: {} };
  for (const [b, v] of Object.entries(s.brands)) {
    out.brands[b] = b === business ? v : { waiting: v.waiting, waiting_night: v.waiting_night, failed_total: v.failed_total };
  }
  out.how_to_read = s.how_to_read;
  return out;
}
