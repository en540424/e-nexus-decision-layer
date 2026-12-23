/**
 * T7 → 外付けハードディスクの夜中の控え（2026-12-21・Human 決定・docs/t7-mirror-guide.md）。依存ゼロ。
 *
 * - 控え用のディスクは名前ではなく、直下の印の file（MARKER）で見分ける。印はえんさんが最初に 1 回だけ `enroll` で置く
 *   （家の 2TB など、つないだだけの別のディスクに書かない）。印のあるディスクが無い＝何もしない（エラーにしない）。2 つ以上＝どちらにも書かない
 * - 控えの中は T7 と同じ並び：<ディスク>/T7の控え/<T7 の相対 path>
 * - 消さない作り：T7 で消えた物は控えから消さない（一覧に残すだけ）。T7 で変わった物は、控えの前の版を
 *   <ディスク>/T7の控え_以前の版/<YYYY-MM-DD>/<相対 path> へ移してから新しい版を写す（世代が残る）
 * - 変わったかは大きさと更新時刻（2 秒の幅＝exFAT の時刻の粗さ）。写した後は大きさと sha256 で照合（1 GiB より大きい物は頭と尻の 8 MiB と大きさ）
 * - 時間の上限（until）を過ぎたら新しい file に手をつけない（朝の MT5・Windows に響かせない。続きは次の夜）
 * - 写さない物：OS の物・AppleDouble（`._*`）・T7 の作業場所（.enexus-t7 は records だけ写す）・symlink・特殊 file
 */
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statfsSync, unlinkSync, utimesSync, writeFileSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { attachDisk, detachDisk, rememberDisk, volumeUuid } from './hikae-disk.mjs';
import { GIB, jstParts, loadT7Layout, nfc, t7Accessible, t7Mounted } from './t7.mjs';

export const MARKER = '.enexus-hikae.json';
export const MARKER_SCHEMA = 'enexus-hikae-v1';
export const MIRROR_DIR = 'T7の控え';
export const OLD_DIR = 'T7の控え_以前の版';
export const WORK_DIR = '.enexus-hikae';
export const RESERVE_BYTES = 10 * GIB;
const FULL_HASH_MAX = GIB;
const PART = 8 * 1024 * 1024;

export class MirrorError extends Error { constructor(code) { super(code); this.code = code; } }

/** /Volumes の中で印のあるディスク（T7 と起動ディスクは除く）。返り値：{ found: [path…] } */
export function findTargets({ volumes = '/Volumes', exclude = [], accessible = t7Accessible } = {}) {
  let names = [];
  try { names = readdirSync(volumes); } catch { return { found: [] }; }
  const found = [];
  for (const n of names) {
    const root = path.join(volumes, n);
    if (exclude.some((x) => nfc(x) === nfc(root))) continue;
    try {
      const st = lstatSync(root);
      if (st.isSymbolicLink() || !st.isDirectory()) continue; // 「Macintosh HD」は / への symlink
      if (!accessible(root)) continue; // 許可の無い外付けを開いて固まらない（2026-12-21）
      const m = JSON.parse(readFileSync(path.join(root, MARKER), 'utf8'));
      if (m?.schema === MARKER_SCHEMA && m.source === 'T7') found.push(root);
    } catch { /* 印が無い */ }
  }
  return { found };
}

/** 印を置く（えんさんが 1 回だけ）。/Volumes/<名前> だけ・T7 と起動ディスクには置かない・既にあれば何もしない */
export function enroll(volume, { now = Date.now(), t7 = loadT7Layout().volume, force = false } = {}) {
  if (!force && !/^\/Volumes\/[^/]+$/.test(volume)) throw new MirrorError('not_a_volume');
  if (nfc(volume) === nfc(t7)) throw new MirrorError('is_t7');
  const st = lstatSync(volume);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new MirrorError('not_a_volume');
  if (!force && st.dev === lstatSync('/').dev) throw new MirrorError('is_startup_disk');
  const p = path.join(volume, MARKER);
  if (existsSync(p)) return { already: true };
  writeFileSync(p, `${JSON.stringify({ schema: MARKER_SCHEMA, source: 'T7', enrolled_at: new Date(now).toISOString(), note: 'E-NEXUS の T7 の控え用のディスクの印（消すと夜中の控えが止まる）' }, null, 1)}\n`, { flag: 'wx' });
  return { enrolled: true };
}

function sameTime(a, b) { return Math.abs(a - b) < 2000; }

function hashPart(p, size) {
  const h = createHash('sha256');
  const fd = openSync(p, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    const read = (from, len) => { let off = 0; while (off < len) { const n = readSync(fd, buf, 0, Math.min(buf.length, len - off), from + off); if (!n) break; h.update(buf.subarray(0, n)); off += n; } };
    if (size <= FULL_HASH_MAX) read(0, size);
    else { read(0, PART); read(size - PART, PART); h.update(String(size)); }
  } finally { closeSync(fd); }
  return h.digest('hex');
}

/** 写すかを決める T7 の直下の名前（OS の物・AppleDouble・作業場所は外す） */
function topIncluded(name, layout) {
  if (name.startsWith('._')) return false;
  if (layout.os_managed_top_level.some((x) => nfc(x) === nfc(name))) return false;
  if (name.startsWith('.') && name !== layout.program_dir) return false;
  return true;
}

/**
 * 1 回の控え。source：T7・target：印のあるディスク。until：この時刻（ms）を過ぎたら新しい file に手をつけない。
 * 返り値：{ copied, updated, unchanged, skipped, gone, bytes, stopped?, errors }
 */
export function mirrorOnce({ source, target, now = Date.now(), until = Infinity, layout = loadT7Layout(), clock = Date.now, log = () => {} }) {
  const day = jstParts(now).day;
  const dst = path.join(target, MIRROR_DIR);
  const old = path.join(target, OLD_DIR, day);
  const work = path.join(target, WORK_DIR);
  for (const d of [dst, work]) mkdirSync(d, { recursive: true });
  const r = { copied: 0, updated: 0, unchanged: 0, skipped: 0, gone: 0, bytes: 0, errors: [] };
  const seen = new Set();
  const stack = [''];
  let stopped = null;
  const free = () => { try { const s = statfsSync(target); return Number(s.bavail) * Number(s.bsize); } catch { return 0; } };
  while (stack.length && !stopped) {
    const rel = stack.pop();
    let ents;
    try { ents = readdirSync(path.join(source, rel), { withFileTypes: true }); } catch { r.errors.push('read_dir'); continue; }
    for (const e of ents) {
      if (rel === '' && !topIncluded(e.name, layout)) continue;
      if (e.name.startsWith('._') || e.name === '.DS_Store') continue;
      if (rel === '' && e.name === layout.program_dir) { // 作業場所は records だけ
        seen.add(nfc(e.name));
        if (existsSync(path.join(source, e.name, 'records'))) { stack.push(path.join(e.name, 'records')); seen.add(nfc(path.join(e.name, 'records'))); mkdirSync(path.join(dst, nfc(e.name), 'records'), { recursive: true }); }
        continue;
      }
      const srel = rel ? path.join(rel, e.name) : e.name;
      const nrel = nfc(srel);
      seen.add(nrel);
      if (e.isSymbolicLink()) { r.skipped += 1; continue; }
      if (e.isDirectory()) {
        // 控えの側に同じ名前の file がある（T7 で file → フォルダに変わった）：その file を以前の版へ移してからフォルダを作る（消さない・独立検品 S5）
        try {
          const dp = path.join(dst, nrel);
          let dt = null; try { dt = lstatSync(dp); } catch { /* 無い */ }
          if (dt && !dt.isDirectory()) { const op = path.join(old, nrel); mkdirSync(path.dirname(op), { recursive: true }); renameSync(dp, existsSync(op) ? `${op}.${Date.now()}` : op); }
          mkdirSync(dp, { recursive: true });
          stack.push(srel);
        } catch (err) { r.errors.push(err?.code ?? 'mkdir_failed'); }
        continue;
      }
      if (!e.isFile()) { r.skipped += 1; continue; }
      if (clock() > until) { stopped = 'until'; break; }
      const sp = path.join(source, srel);
      const tp = path.join(dst, nrel);
      let ss;
      try { ss = lstatSync(sp); } catch { continue; }
      let ts = null;
      try { ts = lstatSync(tp); } catch { /* 無い */ }
      if (ts && ts.isFile() && ts.size === ss.size && sameTime(ts.mtimeMs, ss.mtimeMs)) { r.unchanged += 1; continue; }
      if (free() - ss.size < RESERVE_BYTES) { stopped = 'disk_full'; break; }
      const tmp = path.join(work, `copy-${process.pid}-${Date.now()}.part`);
      try {
        copyFileSync(sp, tmp);
        utimesSync(tmp, ss.atime, ss.mtime);
        const back = lstatSync(tmp);
        if (back.size !== ss.size || hashPart(tmp, back.size) !== hashPart(sp, ss.size)) throw new MirrorError('verify_failed');
        if (ts && ts.isDirectory()) throw new MirrorError('dir_in_the_way'); // 控えの側がフォルダ（T7 でフォルダ → file）：控えのフォルダは消さない＝この file は写さずに知らせる
        if (ts) {
          // 前の版を以前の版へ（消さない）。同じ日の 2 回目は名前に時刻を足す
          const op = path.join(old, nrel);
          mkdirSync(path.dirname(op), { recursive: true });
          renameSync(tp, existsSync(op) ? `${op}.${Date.now()}` : op);
          r.updated += 1;
        } else r.copied += 1;
        mkdirSync(path.dirname(tp), { recursive: true });
        renameSync(tmp, tp);
        r.bytes += ss.size;
        log({ event: ts ? 'updated' : 'copied', size: ss.size });
      } catch (err) {
        try { unlinkSync(tmp); } catch { /* 無い */ }
        r.errors.push(err?.code ?? 'copy_failed');
      }
    }
  }
  if (stopped) r.stopped = stopped;
  // T7 で消えた物（控えには残す）：一覧を作業場所に書く（数だけ返す）。途中で止まった回は数えない（まだ見ていない所を消えたと言わない）
  if (!stopped && !r.errors.length) { // 途中の失敗がある回は数えない（見ていない所を「消えた」と言わない）
    const gone = [];
    const walk = (rel) => {
      let ents; try { ents = readdirSync(path.join(dst, rel), { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const nr = nfc(rel ? path.join(rel, e.name) : e.name);
        if (e.name.startsWith('._') || e.name === '.DS_Store') continue;
        if (!seen.has(nr)) { gone.push(nr); continue; }
        if (e.isDirectory()) walk(nr);
      }
    };
    walk('');
    r.gone = gone.length;
    writeFileSync(path.join(work, 'T7で消えた物.txt'), gone.length ? `${gone.join('\n')}\n` : '');
  }
  appendFileSync(path.join(work, 'runs.jsonl'), `${JSON.stringify({ at: new Date(now).toISOString(), ...r })}\n`);
  return r;
}

/**
 * 夜の 1 回（CLI と launchd）。ディスクが無い・T7 が無い時は静かに何もしない。
 * state（Mac の状態の folder）がある時（2026-12-23）：印のあるディスクが見えなければ、覚えているディスクをつなぎ直してから写し、終わったら（途中で止まった・失敗した時も）取り外す。
 * 返り値の disk_attach・disk_detach に結果。取り外せない時は無理に外さない（in_use）
 */
export function nightly({ layout = loadT7Layout(), source = layout.volume, volumes = '/Volumes', until, now = Date.now(), log, mounted = (r) => t7Mounted(r) && t7Accessible(r), state = null, disk = { attach: attachDisk, detach: detachDisk, uuid: volumeUuid }, mirror = mirrorOnce } = {}) {
  if (!mounted(source)) return { status: 'no_t7' };
  let { found } = findTargets({ volumes, exclude: [source] });
  const extra = {};
  if (!found.length && state) {
    extra.disk_attach = disk.attach(state);
    if (extra.disk_attach === 'attached') ({ found } = findTargets({ volumes, exclude: [source] }));
  }
  if (found.length === 0) return { status: extra.disk_attach === 'attached' ? 'no_marker' : extra.disk_attach === 'attach_failed' ? 'attach_failed' : 'no_disk', ...extra };
  if (found.length > 1) return { status: 'several_disks', count: found.length, ...extra };
  const target = found[0];
  let out;
  try {
    if (state) { try { rememberDisk(state, disk.uuid(target)); } catch { extra.disk_not_remembered = true; } } // 覚えられなくても、写して外す（独立検品 L2）
    const r = mirror({ source, target, now, until, layout, log });
    out = { status: r.errors.length ? 'done_with_errors' : r.stopped ? `stopped_${r.stopped}` : 'done', disk: path.basename(target), ...r };
  } catch (e) { out = { status: 'failed', code: e?.code ?? 'failed', disk: path.basename(target) }; }
  if (state) { try { extra.disk_detach = disk.detach(target, { marker: MARKER }); } catch { extra.disk_detach = 'failed'; } }
  return { ...out, ...extra };
}
