/**
 * 作業 session の台帳と、作業終了時の安全な片づけ（2026-12-04・docs/storage-operations.md）。
 *
 * 正本（Vault『作業ファイル保存・終了時整理_正本』）の共通ルールを機械で守る：
 *   5. 専用作業フォルダ内で「片づけ可」と事前に分類した一時出力だけを削除する
 *   6. クラウドの同期完了が未確認なら、ローカルコピーを消さない
 *   7. 終了報告に作業前後の空き容量を書く
 * 加えて、並列の session・別 repo の作業中の物を消さない／途中で終わった session の物は残す／何度やり直しても壊れない（冪等）。
 *
 * 台帳は端末ごと（<state_root>/sessions/<sid>.json・journal.jsonl）。端末をまたいだ共有はしない（各端末の disk はその端末の物）。
 * 消すのは：自分の session の scratch（<scratch_root>/<sid>/）と、自分が auto_kinds で登録した物だけ。それ以外は「候補」として報告して Human を待つ。
 *
 * 削除の安全（2026-12-04 独立監査の後に作り直し）：
 *   - path の比較は macOS・Windows では大文字小文字を区別しない（APFS・NTFS の既定）。`..` で始まる名前を外と取り違えない
 *   - 登録の時と今の realpath が違う（途中の folder が symlink に替わった等）物は消さない。scratch が symlink なら始めない
 *   - repo・作業の範囲・scratch_root・state_root・home と同じか、それを含む物は消さない
 *   - 中身に policy の触らない物（.git・node_modules・設定 file 等）・守る物がある folder は丸ごと消さず、中へ降りて分ける
 *   - 計画は lock の外、1 件ずつ lock の中で守る物を読み直して確かめ、同じ folder の中で名前を替えて（trash）から lock の外で消す
 *   - 自分の never_auto・未確認の local-copy・使用中の印、他の session（終わった session の残した物を含む）の物は守る
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from 'node:path';

export const SESSION_SCHEMA = 'enexus-storage-session-v1';
/** 小文字だけ（大文字小文字を区別しない file system で別の sid が同じ file にならない）・末尾は英数字（Windows は末尾の . を落とす） */
export const SID_RE = /^[a-z0-9][a-z0-9._-]{2,126}[a-z0-9]$/;
const GIB = 1024 ** 3;
const PRESERVE_METHODS = Object.freeze(['git-pushed', 'relay-sent', 'rclone-check', 'size-hash-match', 'cloud-client-synced', 'manual-human']);
const LOCK_WAIT_MS = Math.min(30_000, Math.max(200, Number(process.env.EDL_SG_LOCK_WAIT_MS) || 30_000)); // env は試験用（短くするだけ・30 秒より長くはしない）
const LOCK_STALE_MS = 2 * 60_000; // lock は 1 件の確かめ・名前の替えの間だけ持つ（短い）
const LOCK_HARD_MS = 30 * 60_000; // pid が別の process に使い回されても、これより古い lock は壊す
const TRASH_PREFIX = '.sg-trash-';

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const gib = (b) => (b == null ? null : Math.round((b / GIB) * 100) / 100);
const foldCase = (platform) => platform === 'win32' || platform === 'darwin';

/** 実の path（存在すれば realpath。無ければある一番近い親を realpath にして残りを足す）。大文字小文字はそのまま */
export function canon(p) {
  const abs = resolve(p);
  let base = abs;
  const rest = [];
  for (;;) {
    try { return join(realpathSync.native(base), ...rest); } catch {
      const up = dirname(base);
      if (up === base) return abs;
      rest.unshift(basename(base));
      base = up;
    }
  }
}
const keyOf = (p, platform = process.platform) => (foldCase(platform) ? resolve(p).toLowerCase() : resolve(p));
export function samePath(a, b, platform = process.platform) { return keyOf(a, platform) === keyOf(b, platform); }
/** child が parent と同じか、その中か（`..cache` のような名前を外と取り違えない） */
export function inside(child, parent, platform = process.platform) {
  const rel = relative(keyOf(parent, platform), keyOf(child, platform));
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return !(rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../'));
}
const strictlyInside = (child, parent, platform) => inside(child, parent, platform) && !samePath(child, parent, platform);
const overlaps = (a, b, platform) => inside(a, b, platform) || inside(b, a, platform);

export function ledgerPaths(stateRoot) {
  return { root: stateRoot, sessions: join(stateRoot, 'sessions'), journal: join(stateRoot, 'journal.jsonl'), lock: join(stateRoot, 'ledger.lock') };
}

function ensureDirs(L) {
  mkdirSync(L.sessions, { recursive: true, mode: 0o700 });
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** lock：dir＋持ち主の file。壊すのは「2 分より古く持ち主の process が居ない」か「30 分より古い」時だけ。壊した後、壊した物が判断した物と同じかを確かめる */
function withLock(L, fn) {
  ensureDirs(L);
  const until = Date.now() + LOCK_WAIT_MS;
  const token = randomBytes(6).toString('hex');
  for (;;) {
    try {
      mkdirSync(L.lock);
      writeFileSync(join(L.lock, 'owner'), JSON.stringify({ pid: process.pid, token, at: Date.now() }), { mode: 0o600 });
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const age = Date.now() - statSync(L.lock).mtimeMs;
        let owner = null;
        try { owner = JSON.parse(readFileSync(join(L.lock, 'owner'), 'utf8')); } catch { /* 書きかけ */ }
        if ((age > LOCK_STALE_MS && !pidAlive(owner?.pid)) || age > LOCK_HARD_MS) {
          // 名前を替えてから、替えた物が判断した lock と同じかを確かめる。違えば（別の待ち手が先に壊して新しい lock を作った）戻す
          const moved = `${L.lock}.broken-${token}`;
          renameSync(L.lock, moved);
          let got = null;
          try { got = JSON.parse(readFileSync(join(moved, 'owner'), 'utf8')); } catch { /* 持ち主の file が無い lock */ }
          if ((got?.token ?? null) !== (owner?.token ?? null)) {
            try { renameSync(moved, L.lock); } catch { /* 戻せない＝その間に別の lock ができた。替えた物は消さずに残す */ }
            if (Date.now() > until) throw Object.assign(new Error('ledger is busy'), { code: 'ledger_busy' }); // ここも期限を守る（監査 2026-12-04 L5）
            sleepSync(50);
            continue;
          }
          rmSync(moved, { recursive: true, force: true });
          continue;
        }
      } catch {
        // 壊せない（Windows で anti-virus・索引・同期の client が lock を握って rename が EPERM 等）。待ちの期限を守る＝回り続けない（2026-12-04 Windows 監査）
        if (Date.now() > until) throw Object.assign(new Error('ledger is busy'), { code: 'ledger_busy' });
        sleepSync(50);
        continue;
      }
      if (Date.now() > until) throw Object.assign(new Error('ledger is busy'), { code: 'ledger_busy' });
      sleepSync(50);
    }
  }
  try { return fn(); } finally {
    try {
      const owner = JSON.parse(readFileSync(join(L.lock, 'owner'), 'utf8'));
      if (owner.token === token) rmSync(L.lock, { recursive: true, force: true });
    } catch { /* 既に無い */ }
  }
}

function writeAtomic(file, obj) {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
  renameOver(tmp, file);
}

/** 置き換えの rename。Windows では読み手・anti-virus・同期の client が開いている間は EPERM／EACCES／EBUSY になる＝短く数回だけやり直す（それでも駄目なら投げる） */
export function renameOver(from, to, { platform = process.platform, rename = renameSync, tries = 5 } = {}) {
  for (let i = 1; ; i += 1) {
    try { return rename(from, to); } catch (e) {
      if (platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || i >= tries) throw e;
      sleepSync(50 * i);
    }
  }
}

function journal(L, event, fields, now) {
  appendFileSync(L.journal, `${JSON.stringify({ at: now.toISOString(), event, ...fields })}\n`, { mode: 0o600 });
}

const sessionFile = (L, sid) => join(L.sessions, `${sid}.json`);

function readSession(L, sid) {
  const f = sessionFile(L, sid);
  if (!existsSync(f)) return null;
  return JSON.parse(readFileSync(f, 'utf8'));
}

export function readAllSessions(L) {
  if (!existsSync(L.sessions)) return [];
  const out = [];
  for (const name of readdirSync(L.sessions)) {
    if (!name.endsWith('.json')) continue;
    try { const s = JSON.parse(readFileSync(join(L.sessions, name), 'utf8')); if (s.schema === SESSION_SCHEMA) out.push(s); } catch { /* 壊れた file は読まない（消さない） */ }
  }
  return out;
}

/** 見かけの状態：active・stale（SessionEnd が来ないまま heartbeat が古い＝PC の停止・強制終了）・ended・finishing・finished */
export function statusOf(s, now, staleMinutes) {
  if (s.state === 'active' && now.getTime() - Date.parse(s.heartbeat_at) > staleMinutes * 60_000) return 'stale';
  return s.state;
}

function checkSid(sid) {
  if (!SID_RE.test(sid ?? '')) throw Object.assign(new Error('session id must be lowercase [a-z0-9._-], 4-128 chars, starting and ending with [a-z0-9]'), { code: 'sid_invalid' });
}

function touch(s, now) { s.heartbeat_at = now.toISOString(); }

/** repo として受け付けない場所（file system の根・home）。作業の範囲が広がりすぎる */
function repoOrNull(repo, platform) {
  if (!repo) return null;
  const p = canon(repo);
  if (samePath(p, parsePath(p).root, platform) || samePath(p, canon(homedir()), platform)) return null;
  return p;
}

/**
 * session を始める（同じ sid でもう一度呼ぶと heartbeat を進めるだけ＝冪等）。scratch（<scratch_root>/<sid>）を作る。
 * finished・finishing の sid は使い直さない。scratch が symlink・ただの file・scratch_root の外へ解決される時は始めない。
 */
export function startSession({ stateRoot, scratchRoot, sid, repo = null, label = null, deviceId = null, now = new Date(), platform = process.platform }) {
  checkSid(sid);
  const L = ledgerPaths(stateRoot);
  return withLock(L, () => {
    const cur = readSession(L, sid);
    if (cur) {
      if (cur.state === 'finished' || cur.state === 'finishing') throw Object.assign(new Error(`session is ${cur.state}`), { code: `session_${cur.state}` });
      if (cur.state === 'ended') cur.state = 'active'; // 再開（resume）
      touch(cur, now);
      writeAtomic(sessionFile(L, sid), cur);
      journal(L, 'resume', { session: sid }, now);
      return { session: cur, resumed: true };
    }
    mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
    const root = canon(scratchRoot);
    const scratch = join(root, sid);
    try { mkdirSync(scratch, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const st = lstatSync(scratch);
    if (st.isSymbolicLink() || !st.isDirectory() || !samePath(canon(scratch), scratch, platform)) throw Object.assign(new Error('scratch dir is not a plain directory under scratch_root'), { code: 'scratch_not_plain_dir' });
    const s = {
      schema: SESSION_SCHEMA,
      session: sid,
      device_id: deviceId,
      label,
      repo: repoOrNull(repo, platform),
      scratch_root: root,
      scratch_dir: scratch,
      started_at: now.toISOString(),
      heartbeat_at: now.toISOString(),
      state: 'active',
      entries: [],
      uses: [],
      preserve: [],
      reservations: [],
      trash: [],
      finish: null,
    };
    writeAtomic(sessionFile(L, sid), s);
    journal(L, 'start', { session: sid }, now);
    return { session: s, resumed: false };
  });
}

function mutate(stateRoot, sid, now, fn) {
  checkSid(sid);
  const L = ledgerPaths(stateRoot);
  return withLock(L, () => {
    const s = readSession(L, sid);
    if (!s) throw Object.assign(new Error('session not found'), { code: 'session_not_found' });
    if (s.state === 'finished' || s.state === 'finishing') throw Object.assign(new Error(`session is ${s.state}`), { code: `session_${s.state}` });
    const all = readAllSessions(L);
    const r = fn(s, all, L);
    touch(s, now);
    writeAtomic(sessionFile(L, sid), s);
    return r;
  });
}

/** 生きている印（UserPromptSubmit の hook 等）。stale と取り違えられないように */
export function heartbeat({ stateRoot, sid, now = new Date() }) {
  return mutate(stateRoot, sid, now, () => ({ ok: true }));
}

/** 他の session の scratch の中は登録させない（他の session の物を自分の物にしない） */
function assertNotOthers(p, s, all, platform) {
  for (const o of all) {
    if (o.session === s.session || o.state === 'finished') continue;
    if (inside(p, o.scratch_dir, platform)) throw Object.assign(new Error('path is inside another session\'s scratch'), { code: 'path_owned_by_other_session' });
  }
}

/** 片づけの分類を登録する（同じ path は上書き＝冪等）。kind は policy の auto／needs_preserve／never_auto のどれか */
export function registerEntry({ stateRoot, sid, path, kind, regenerate = null, policy, now = new Date(), platform = process.platform }) {
  const c = policy.cleanup;
  const known = [...c.auto_kinds, ...c.needs_preserve_confirmed_kinds, ...c.never_auto_kinds];
  if (!known.includes(kind)) throw Object.assign(new Error(`kind must be one of ${known.join('|')}`), { code: 'kind_unknown' });
  if (!isAbsolute(path ?? '')) throw Object.assign(new Error('path must be absolute'), { code: 'path_not_absolute' });
  if (c.auto_kinds.includes(kind) && kind !== 'scratch' && !regenerate) throw Object.assign(new Error('auto kinds need --regenerate (how to make it again)'), { code: 'regenerate_required' });
  return mutate(stateRoot, sid, now, (s, all) => {
    const p = canon(path);
    assertNotOthers(p, s, all, platform);
    // repo・scratch_root・state_root と同じか、それを含む物は登録しない（丸ごと消える）
    for (const r of [s.repo, ...all.map((o) => o.repo), s.scratch_root, canon(stateRoot)].filter(Boolean)) {
      if (inside(r, p, platform)) throw Object.assign(new Error('path is (or contains) a repo / scratch root / state root'), { code: 'path_contains_root' });
    }
    if (c.auto_kinds.includes(kind) && isGitTop(p)) throw Object.assign(new Error('path is a git working tree'), { code: 'path_contains_root' });
    s.entries = s.entries.filter((e) => !samePath(e.path, p, platform));
    s.entries.push({ path: p, kind, regenerate, registered_at: now.toISOString() });
    return { path: p, kind };
  });
}

/** 他の session が使う（読む）path の印。印がある間、他の session はそこを片づけない */
export function registerUse({ stateRoot, sid, path, now = new Date(), platform = process.platform }) {
  if (!isAbsolute(path ?? '')) throw Object.assign(new Error('path must be absolute'), { code: 'path_not_absolute' });
  return mutate(stateRoot, sid, now, (s) => {
    const p = canon(path);
    if (!s.uses.some((u) => samePath(u, p, platform))) s.uses.push(p);
    return { path: p };
  });
}

/** 成果物の保全の予定（pending）。確認（confirm）が済むまで、その path とその中は片づけない */
export function addPreserve({ stateRoot, sid, path, destClass, localRequired = false, policy, now = new Date(), platform = process.platform }) {
  if (!isAbsolute(path ?? '')) throw Object.assign(new Error('path must be absolute'), { code: 'path_not_absolute' });
  if (!Object.hasOwn(policy.destinations, destClass ?? '') || destClass === '$comment') throw Object.assign(new Error('dest class unknown (see policies/storage/storage-policy.json destinations)'), { code: 'dest_class_unknown' });
  return mutate(stateRoot, sid, now, (s) => {
    const p = canon(path);
    const prev = s.preserve.find((x) => samePath(x.path, p, platform));
    if (prev) { prev.dest_class = destClass; prev.local_required = !!localRequired; return { path: p, status: prev.status, destination: policy.destinations[destClass] }; }
    s.preserve.push({ path: p, dest_class: destClass, local_required: !!localRequired, status: 'pending', added_at: now.toISOString() });
    return { path: p, status: 'pending', destination: policy.destinations[destClass] };
  });
}

/** 保全の確認（同期・照合が済んだ）。evidence は短い文（Secret・URL の鍵を入れない） */
export function confirmPreserve({ stateRoot, sid, path, method, evidence, now = new Date(), platform = process.platform }) {
  if (!PRESERVE_METHODS.includes(method)) throw Object.assign(new Error(`method must be one of ${PRESERVE_METHODS.join('|')}`), { code: 'method_unknown' });
  if (typeof evidence !== 'string' || evidence.length < 3 || evidence.length > 200 || /[\u0000-\u001f]/.test(evidence)) throw Object.assign(new Error('evidence must be 3-200 printable chars'), { code: 'evidence_invalid' });
  return mutate(stateRoot, sid, now, (s) => {
    const p = canon(path);
    const x = s.preserve.find((e) => samePath(e.path, p, platform));
    if (!x) throw Object.assign(new Error('no preserve entry for this path (add it first)'), { code: 'preserve_not_found' });
    Object.assign(x, { status: 'confirmed', method, evidence, confirmed_at: now.toISOString() });
    return { path: p, status: 'confirmed' };
  });
}

export function freeBytesOf(p) {
  try { const st = statfsSync(p); return Number(st.bavail) * Number(st.bsize); } catch { return null; }
}
function volumeOf(p) {
  let cur = resolve(p);
  for (;;) { try { return statSync(cur).dev; } catch { const up = dirname(cur); if (up === cur) return null; cur = up; } }
}

/**
 * 大きな作業を始めてよいか（複数の session の予約の合計を引いて判断・正本「35 GiB を下回りそうなら始めない」「大きさ＋5 GB」）。
 * ok／warn は予約を記録する（finish か release で外れる）。block は記録しない。
 */
export function admit({ stateRoot, sid, gibNeeded, label = null, targetPath, thresholds, staleMinutes, now = new Date(), freeBytes = freeBytesOf, volume = volumeOf }) {
  if (!(gibNeeded > 0) || gibNeeded > 100_000) throw Object.assign(new Error('gib must be > 0'), { code: 'gib_invalid' });
  return mutate(stateRoot, sid, now, (s, all) => {
    const target = targetPath ?? s.scratch_dir;
    const vol = volume(target);
    const free = freeBytes(target);
    if (free == null) return { decision: 'block', reason: 'free_space_unknown' };
    const others = all.filter((o) => o.session !== s.session && statusOf(o, now, staleMinutes) === 'active')
      .flatMap((o) => o.reservations).filter((r) => r.volume === vol).reduce((a, r) => a + r.gib, 0);
    const own = s.reservations.filter((r) => r.volume === vol).reduce((a, r) => a + r.gib, 0);
    const after = gib(free) - others - own - gibNeeded - thresholds.large_job_margin_gib;
    const decision = after < thresholds.block_gib ? 'block' : after < thresholds.warn_gib ? 'warn' : 'ok';
    const out = { decision, free_gib: gib(free), reserved_others_gib: others, reserved_own_gib: own, needed_gib: gibNeeded, margin_gib: thresholds.large_job_margin_gib, after_gib: Math.round(after * 100) / 100, warn_gib: thresholds.warn_gib, block_gib: thresholds.block_gib };
    if (decision !== 'block') {
      const id = `r-${randomBytes(4).toString('hex')}`;
      s.reservations.push({ id, gib: gibNeeded, label, volume: vol, at: now.toISOString() });
      out.reservation = id;
    }
    return out;
  });
}

export function release({ stateRoot, sid, reservation, now = new Date() }) {
  return mutate(stateRoot, sid, now, (s) => {
    const n = s.reservations.length;
    // reservation を指定しなければ、この session の予約を全部外す
    s.reservations = reservation ? s.reservations.filter((r) => r.id !== reservation) : [];
    return { released: n - s.reservations.length };
  });
}

/** SessionEnd：片づけはしない（何が要るか分からない）。印だけ ended にし、予約を外す */
export function endSession({ stateRoot, sid, reason = null, now = new Date() }) {
  checkSid(sid);
  const L = ledgerPaths(stateRoot);
  return withLock(L, () => {
    const s = readSession(L, sid);
    if (!s) return { ok: false, code: 'session_not_found' };
    if (s.state !== 'active') return { ok: true, state: s.state, unchanged: true };
    s.ended_at = now.toISOString();
    s.end_reason = typeof reason === 'string' ? reason.slice(0, 40) : null;
    s.reservations = [];
    // 何も置かず・何も登録しなかった session は、空の scratch を消して終わりにする（hook が作る空の folder を溜めない）。
    // 1 つでも中身・登録・保全・使用の印があれば ended のまま（中身の判断は finish --recover）
    const nothing = !s.entries.length && !s.preserve.length && !s.uses.length;
    let empty = false;
    if (nothing) {
      try {
        const st = lstatSync(s.scratch_dir);
        empty = st.isDirectory() && !st.isSymbolicLink() && readdirSync(s.scratch_dir).length === 0;
        if (empty) rmdirSync(s.scratch_dir);
      } catch (e) { empty = e.code === 'ENOENT'; }
    }
    if (nothing && empty) {
      s.state = 'finished';
      s.finish = { session: sid, empty: true, deleted: [], kept: [], needs_human: [], absent: [], failed: [], preserve: { pending: [], confirmed: [] }, finished_at: now.toISOString() };
      writeAtomic(sessionFile(L, sid), s);
      journal(L, 'end_empty', { session: sid, reason: s.end_reason }, now);
      return { ok: true, state: 'finished', empty: true };
    }
    s.state = 'ended';
    writeAtomic(sessionFile(L, sid), s);
    journal(L, 'end', { session: sid, reason: s.end_reason }, now);
    return { ok: true, state: 'ended' };
  });
}

// ---- 片づけの計画 ----

/** policy の「決して触らない」に当たるか（path の部品・名前・前置き） */
export function policyProtected(p, policy, platform = process.platform) {
  const c = policy.cleanup;
  const norm = (x) => (foldCase(platform) ? x.toLowerCase() : x);
  const parts = p.split(/[\\/]+/).map(norm);
  if (c.never_touch_segments.some((seg) => parts.includes(norm(seg)))) return 'policy_segment';
  if (c.never_touch_names.map(norm).includes(norm(basename(p)))) return 'policy_name';
  if (c.never_touch_prefixes.some((pre) => inside(p, pre, platform))) return 'policy_prefix';
  return null;
}

/** 守る path（理由つき）。自分の session の守る物と、他の全部の session（終わった物を含む）の物 */
export function guardsFor({ session: s, all, policy, node }) {
  const c = policy.cleanup;
  const g = [];
  const add = (path, reason) => { if (typeof path === 'string' && path) g.push({ path, reason }); };
  for (const o of all) {
    const own = o.session === s.session;
    for (const x of o.preserve ?? []) {
      if (x.status !== 'confirmed') add(x.path, 'preserve_unconfirmed');
      else if (x.local_required) add(x.path, 'preserve_local_required');
    }
    if (own) {
      for (const e of o.entries ?? []) {
        if (c.auto_kinds.includes(e.kind)) continue;
        const confirmedCopy = c.needs_preserve_confirmed_kinds.includes(e.kind) && (o.preserve ?? []).some((x) => x.status === 'confirmed' && !x.local_required && inside(e.path, x.path));
        if (!confirmedCopy) add(e.path, 'own_needs_human');
      }
      for (const u of o.uses ?? []) add(u, 'own_in_use');
      continue;
    }
    if (o.state !== 'finished') {
      add(o.scratch_dir, 'other_session');
      for (const e of o.entries ?? []) add(e.path, 'other_session');
      for (const u of o.uses ?? []) add(u, 'other_session');
    } else {
      // 終わった session が残した物（消さなかった理由のある物）は、別の session からも守る
      for (const e of o.entries ?? []) if (!c.auto_kinds.includes(e.kind)) add(e.path, 'finished_session_kept');
      for (const k of [...(o.finish?.kept ?? []), ...(o.finish?.needs_human ?? [])]) add(k.path, 'finished_session_kept');
    }
    for (const k of [...(o.finish_attempt?.kept ?? []), ...(o.finish_attempt?.needs_human ?? [])]) add(k.path, 'other_session');
  }
  for (const p of [...(node?.protected_roots ?? []), ...Object.values(node?.cloud ?? {}).map((x) => x?.local_root).filter(Boolean)]) add(canon(p), 'protected_root');
  return g;
}

/** 消してはいけない「根」（同じか、それを含む物は消さない）。全部の session の repo を含む（他の repo の作業の木を消さない） */
function rootsFor(s, node, all = []) {
  return [s.repo, ...all.map((o) => o.repo), s.scratch_root, ...(node?.work_roots ?? []), node?.scratch_root, node?.state_root, homedir()].filter(Boolean).map((p) => canon(p));
}
/** 直下に .git がある folder＝git の作業の木（repo・worktree・submodule）。中へ降りて分けず、丸ごと残す */
const isGitTop = (p) => { try { lstatSync(join(p, '.git')); return true; } catch { return false; } };

/** 木を lstat だけで歩く（symlink はたどらない）。守る物が中にあるか・最新の mtime・大きさ */
function walk(p, { policy, guards, budget, platform }) {
  let bytes = 0;
  let n = 0;
  let newest = 0;
  let hit = false;
  const stack = [p];
  while (stack.length) {
    const cur = stack.pop();
    let st;
    try { st = lstatSync(cur); } catch { continue; }
    n += 1;
    if (n > budget) return { complete: false, bytes, newest, hit };
    newest = Math.max(newest, st.mtimeMs);
    const isDir = st.isDirectory() && !st.isSymbolicLink();
    if (cur !== p && (policyProtected(cur, policy, platform) || (isDir && isGitTop(cur)) || guards.some((x) => inside(x.path, cur, platform) || inside(cur, x.path, platform)))) {
      hit = true;
      continue; // 守る物の中は数えない・降りない（大きな node_modules で全体が「大きすぎて確かめられない」にならない）
    }
    if (isDir) { try { for (const x of readdirSync(cur)) stack.push(join(cur, x)); } catch { hit = true; } } else bytes += st.size;
  }
  return { complete: true, bytes, newest, hit };
}

/**
 * 片づけの計画（消さない・読むだけ）。
 * 返り値：{ delete:[{path,bytes,isDir}], keep:[{path,reason}], needs_human:[{path,kind,reason}], absent:[path], preserve:{pending,confirmed} }
 */
export function planCleanup({ session: s, all, policy, node, now, recover = false, platform = process.platform }) {
  const c = policy.cleanup;
  const plan = { delete: [], keep: [], needs_human: [], absent: [], preserve: { pending: [], confirmed: [] } };
  const guards = guardsFor({ session: s, all, policy, node });
  const roots = rootsFor(s, node, all);
  for (const x of s.preserve) (x.status === 'confirmed' ? plan.preserve.confirmed : plan.preserve.pending).push(x.path);

  const scratchRoot = s.scratch_root ?? (node?.scratch_root ? canon(node.scratch_root) : dirname(s.scratch_dir));
  const cands = [{ path: s.scratch_dir, kind: 'scratch', isScratch: true }];
  for (const e of s.entries) {
    if (c.auto_kinds.includes(e.kind)) cands.push({ path: e.path, kind: e.kind });
    else if (c.needs_preserve_confirmed_kinds.includes(e.kind)) {
      const ok = s.preserve.some((x) => x.status === 'confirmed' && !x.local_required && inside(e.path, x.path, platform));
      if (ok) cands.push({ path: e.path, kind: e.kind });
      else plan.needs_human.push({ path: e.path, kind: e.kind, reason: 'local_copy_not_confirmed' });
    } else plan.needs_human.push({ path: e.path, kind: e.kind, reason: 'not_auto_kind' });
  }
  const allowed = [s.repo, ...(node?.work_roots ?? []).map((p) => canon(p)), scratchRoot].filter(Boolean);
  const hbCutoff = Date.parse(s.heartbeat_at) + 60_000;
  const recentCutoff = now.getTime() - (c.recent_keep_minutes ?? 180) * 60_000;
  const tooNew = (m) => recover && c.keep_if_modified_after_heartbeat && (m > hbCutoff || m > recentCutoff);
  const budget = c.size_walk_max_entries;

  const visit = (p, isScratchRoot) => {
    let st;
    try { st = lstatSync(p); } catch { plan.absent.push(p); return; }
    const hard = policyProtected(p, policy, platform);
    if (hard) { plan.keep.push({ path: p, reason: hard }); return; }
    const g = guards.find((x) => inside(p, x.path, platform));
    if (g) { plan.keep.push({ path: p, reason: g.reason }); return; }
    const isDir = st.isDirectory() && !st.isSymbolicLink();
    if (!isDir) {
      if (tooNew(st.mtimeMs)) { plan.keep.push({ path: p, reason: 'modified_after_heartbeat' }); return; }
      plan.delete.push({ path: p, bytes: st.size, isDir: false, lstat_ino: st.ino });
      return;
    }
    if (isGitTop(p)) { plan.keep.push({ path: p, reason: 'git_working_tree' }); return; }
    const w = walk(p, { policy, guards, budget, platform });
    if (!w.complete) { plan.keep.push({ path: p, reason: 'too_large_to_check' }); return; }
    if (w.hit || tooNew(w.newest)) {
      // 中に守る物（policy・他の session・保全・自分の Human の判断）か、新しい物がある → 中へ降りて分ける。この dir 自体は残す
      let names = [];
      try { names = readdirSync(p); } catch { plan.keep.push({ path: p, reason: 'unreadable' }); return; }
      for (const n of names) visit(join(p, n), false);
      if (!isScratchRoot) plan.keep.push({ path: p, reason: 'contains_protected' });
      return;
    }
    plan.delete.push({ path: p, bytes: w.bytes, isDir: true, lstat_ino: st.ino, scratch_root: isScratchRoot });
  };

  for (const cand of cands) {
    let st = null;
    try { st = lstatSync(cand.path); } catch { /* 無い */ }
    if (!st) { plan.absent.push(cand.path); continue; }
    // 登録の時と今の実の path が違う（途中の folder が symlink 等に替わった）→ 消さない
    if (!samePath(canon(cand.path), cand.path, platform)) { plan.keep.push({ path: cand.path, reason: 'path_changed_since_registration' }); continue; }
    if (cand.isScratch) {
      if (st.isSymbolicLink() || !st.isDirectory() || !strictlyInside(cand.path, scratchRoot, platform)) { plan.keep.push({ path: cand.path, reason: 'scratch_not_plain_dir' }); continue; }
    } else if (!allowed.some((r) => strictlyInside(cand.path, r, platform))) {
      plan.needs_human.push({ path: cand.path, kind: cand.kind, reason: 'outside_work_roots' });
      continue;
    }
    const r = roots.find((x) => inside(x, cand.path, platform));
    if (r) { plan.keep.push({ path: cand.path, reason: 'contains_root' }); continue; }
    visit(cand.path, !!cand.isScratch);
  }
  // 同じ path を 2 回消さない・消す物の中の物は外す
  const out = [];
  for (const d of plan.delete) {
    if (plan.delete.some((o) => o !== d && strictlyInside(d.path, o.path, platform))) continue;
    if (out.some((o) => samePath(o.path, d.path, platform))) continue;
    out.push(d);
  }
  plan.delete = out;
  return plan;
}

/** 終了時の git の様子（読むだけ・報告用）。git が無い・repo でない時は null */
export function gitSummary(repo, run) {
  if (!repo || !run) return null;
  const r = run('git', ['-C', repo, 'status', '--porcelain=v1', '--branch']);
  if (!r || r.status !== 0) return null;
  const lines = String(r.stdout).split('\n').filter(Boolean);
  const head = lines[0]?.startsWith('##') ? lines.shift() : '';
  const ahead = /ahead (\d+)/.exec(head);
  const behind = /behind (\d+)/.exec(head);
  return { changed: lines.filter((l) => !l.startsWith('??')).length, untracked: lines.filter((l) => l.startsWith('??')).length, ahead: ahead ? Number(ahead[1]) : 0, behind: behind ? Number(behind[1]) : 0, upstream: head.includes('...') };
}

/** 前の回が名前を替えたまま消し損ねた trash を消す（自分の sid の印の付いた名前だけ） */
function clearTrash(s) {
  const left = [];
  for (const t of s.trash ?? []) {
    if (!basename(t).startsWith(`${TRASH_PREFIX}${s.session}-`)) continue;
    try { rmSync(t, { recursive: true, force: true }); } catch { left.push(t); }
  }
  return left;
}

/**
 * 作業の終了：計画 → 1 件ずつ確かめて消す → 報告。何度呼んでも同じ結果に向かう（消した物は absent・finished は前の報告を返す）。
 * active な session はその session 自身（--as）だけ。ended・stale は recover が要る（heartbeat の後・最近に変わった物を残す）。
 * 途中で失敗した（finishing）session をもう一度呼ぶと、最初の回の条件（recover・名乗り）のまま続きをする。
 */
export function finishSession({ stateRoot, sid, policy, node, recover = false, dryRun = false, now = new Date(), freeBytes = freeBytesOf, run = null, callerSid = null, platform = process.platform }) {
  checkSid(sid);
  const L = ledgerPaths(stateRoot);
  const staleMinutes = policy.cleanup.stale_after_minutes;
  // 1) 状態の確かめと finishing の印（lock の中・軽い）
  const prep = withLock(L, () => {
    const s = readSession(L, sid);
    if (!s) throw Object.assign(new Error('session not found'), { code: 'session_not_found' });
    if (s.state === 'finished') return { done: true, report: s.finish };
    const st = statusOf(s, now, staleMinutes);
    let mode;
    if (st === 'finishing') {
      mode = s.finish_mode ?? { recover: true, caller: null };
      if (!mode.recover && callerSid !== sid) throw Object.assign(new Error('this session was being finished by itself; continue with --as <same session id>'), { code: 'session_active_elsewhere' });
    } else if (st === 'active') {
      // active な session を終えられるのは、その session 自身だけ（--as <sid>）。並列の他の session の作業中の物を消さない
      if (callerSid !== sid) throw Object.assign(new Error('an active session can only be finished by itself (pass --as <same session id>)'), { code: 'session_active_elsewhere' });
      mode = { recover: false, caller: sid };
    } else {
      if (!recover) throw Object.assign(new Error(`session is ${st}; re-run with --recover (files changed after its last heartbeat or recently are kept)`), { code: `session_${st}_needs_recover` });
      mode = { recover: true, caller: callerSid };
    }
    if (!dryRun) {
      s.trash = clearTrash(s);
      s.state = 'finishing';
      s.finish_mode = mode;
      s.finishing_since = s.finishing_since ?? now.toISOString();
      s.reservations = [];
      writeAtomic(sessionFile(L, sid), s);
    }
    return { done: false, session: s, all: readAllSessions(L), mode, status: st };
  });
  if (prep.done) return { ...prep.report, already_finished: true };
  const { session: s0, mode } = prep;
  // 2) 計画（lock の外・木を歩く）
  const plan = planCleanup({ session: s0, all: prep.all, policy, node, now, recover: mode.recover, platform });
  const target = s0.scratch_dir;
  const before = freeBytes(existsSync(target) ? target : dirname(target));
  const deleted = [];
  const failed = [];
  if (!dryRun) {
    withLock(L, () => journal(L, 'finish_plan', { session: sid, delete: plan.delete.length, keep: plan.keep.length, needs_human: plan.needs_human.length, recover: mode.recover }, now));
    for (const d of plan.delete) {
      // 3) 1 件ずつ：lock の中で守る物を読み直し、実の path と種類が計画の時と同じかを確かめ、同じ folder の中で名前を替える
      let trash = null;
      try {
        trash = withLock(L, () => {
          const cur = readSession(L, sid);
          const all = readAllSessions(L);
          const guards = guardsFor({ session: cur, all, policy, node });
          const hit = guards.find((x) => overlaps(d.path, x.path, platform));
          if (hit) return { skip: hit.reason };
          let st;
          try { st = lstatSync(d.path); } catch { return { absent: true }; }
          if (st.ino !== d.lstat_ino || (st.isDirectory() && !st.isSymbolicLink()) !== d.isDir || !samePath(canon(d.path), d.path, platform)) return { skip: 'changed_since_plan' };
          const t = join(dirname(d.path), `${TRASH_PREFIX}${sid}-${randomBytes(4).toString('hex')}`);
          cur.trash = [...(cur.trash ?? []), t];
          writeAtomic(sessionFile(L, sid), cur);
          try { renameSync(d.path, t); } catch (e) {
            cur.trash = cur.trash.filter((x) => x !== t);
            writeAtomic(sessionFile(L, sid), cur);
            if (e.code === 'EXDEV' || e.code === 'EBUSY') return { skip: 'mount_point' }; // 別の volume の入口は消さない（Human）
            throw e;
          }
          return { trash: t, guards };
        });
        // 名前を替えた後の中身をもう一度見る（計画の後に書かれた守る物・recover の新しい物があれば元へ戻す）
        if (trash.trash && d.isDir) {
          const w = walk(trash.trash, { policy, guards: trash.guards, budget: policy.cleanup.size_walk_max_entries, platform });
          const fresh = mode.recover && policy.cleanup.keep_if_modified_after_heartbeat && (w.newest > Date.parse(s0.heartbeat_at) + 60_000 || w.newest > now.getTime() - (policy.cleanup.recent_keep_minutes ?? 180) * 60_000);
          if (!w.complete || w.hit || fresh) {
            let back = true;
            try { renameSync(trash.trash, d.path); } catch { back = false; }
            withLock(L, () => {
              const cur = readSession(L, sid);
              if (back) cur.trash = (cur.trash ?? []).filter((x) => x !== trash.trash);
              writeAtomic(sessionFile(L, sid), cur);
            });
            if (back) plan.keep.push({ path: d.path, reason: 'changed_since_plan' });
            else plan.needs_human.push({ path: trash.trash, kind: 'trash', reason: 'could_not_restore' });
            continue;
          }
        }
      } catch (e) {
        failed.push({ path: d.path, code: e.code ?? 'error' });
        withLock(L, () => journal(L, 'delete_failed', { session: sid, path: d.path, code: e.code ?? 'error' }, now));
        continue;
      }
      if (trash.absent) { plan.absent.push(d.path); continue; }
      if (trash.skip) { plan.keep.push({ path: d.path, reason: trash.skip }); continue; }
      try {
        rmSync(trash.trash, { recursive: true, force: true });
        deleted.push(d);
        withLock(L, () => {
          const cur = readSession(L, sid);
          cur.trash = (cur.trash ?? []).filter((t) => t !== trash.trash);
          writeAtomic(sessionFile(L, sid), cur);
          journal(L, 'deleted', { session: sid, path: d.path, bytes: d.bytes }, now);
        });
      } catch (e) {
        failed.push({ path: d.path, code: e.code ?? 'error' });
        withLock(L, () => journal(L, 'delete_failed', { session: sid, path: d.path, code: e.code ?? 'error' }, now));
      }
    }
  }
  const after = freeBytes(existsSync(target) ? target : dirname(target));
  const report = {
    session: sid,
    dry_run: dryRun,
    recovered: mode.recover,
    free_before_gib: gib(before),
    free_after_gib: gib(after),
    deleted: (dryRun ? plan.delete : deleted).map((d) => ({ path: d.path, gib: gib(d.bytes) })),
    deleted_gib: gib((dryRun ? plan.delete : deleted).reduce((a, d) => a + d.bytes, 0)),
    kept: plan.keep,
    needs_human: plan.needs_human,
    absent: plan.absent,
    failed,
    preserve: plan.preserve,
    git: gitSummary(s0.repo, run),
    finished_at: now.toISOString(),
  };
  if (!dryRun) {
    withLock(L, () => {
      const cur = readSession(L, sid);
      // 失敗が残る時は finishing のまま（同じ finish で続きから・最初の回の条件のまま）。残した物の理由は report に
      if (failed.length || (cur.trash ?? []).length) { cur.state = 'finishing'; cur.finish_attempt = report; } else { cur.state = 'finished'; cur.finish = report; }
      writeAtomic(sessionFile(L, sid), cur);
      journal(L, cur.state === 'finished' ? 'finished' : 'finish_partial', { session: sid, deleted: deleted.length, failed: failed.length }, now);
    });
  }
  return report;
}

/** 一覧（状態・予約・保全の未確認の数）。path は出す側で短くする */
export function listSessions({ stateRoot, policy, now = new Date() }) {
  const L = ledgerPaths(stateRoot);
  return readAllSessions(L).map((s) => ({
    session: s.session,
    status: statusOf(s, now, policy.cleanup.stale_after_minutes),
    label: s.label,
    repo: s.repo,
    scratch_dir: s.scratch_dir,
    started_at: s.started_at,
    heartbeat_at: s.heartbeat_at,
    reserved_gib: s.reservations.reduce((a, r) => a + r.gib, 0),
    preserve_pending: s.preserve.filter((x) => x.status !== 'confirmed').length,
    entries: s.entries.length,
  })).sort((a, b) => (a.started_at < b.started_at ? 1 : -1));
}
