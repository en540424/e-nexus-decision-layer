/**
 * 控え 2 つ（ハードディスク・家の外）の最後の結果を Duet の状況のまとめに出す形（2026-12-23）。読むだけ・file の名前は出さない。
 * config.backups = { state: "<mac-runtime-state の絶対 path>" } が無ければ出さない。attention は、えんさんに伝える事だけ（そのまま読める日本語）
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

const OLD_MIN = 36 * 60; // 毎晩動くはず：1 日半動いていなければ知らせる
const read = (p) => { try { const j = JSON.parse(readFileSync(p, 'utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j : null; } catch { return null; } };
const num = (v, none = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : none);
const age = (at, now) => { const t = Date.parse(at ?? ''); return Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 60_000)) : null; };
const code = (s) => (typeof s === 'string' && /^[a-z0-9_]{1,40}$/.test(s) ? s : 'unknown');

const OFFSITE_SAY = {
  stopped_over_limit: '家の外の控え：決めた上限に届いたので、新しい物を上げていません。上限を増やすか、要らない控えを消すかを決めてください',
  stopped_account_low: '家の外の控え：Dropbox 全体の空きが少ないので、新しい物を上げていません',
  stopped_upload_failing: '家の外の控え：Dropbox へ上げられませんでした。続く時は Claude Code に調べてもらってください',
  held_changes: '家の外の控え：一度に多くのファイルが書き換わっていたので、書き換えの分だけ止めています（壊れたり暗号化されたりしていないか確かめてください）',
  failed: '家の外の控え：昨夜は失敗しました。続く時は Claude Code に調べてもらってください',
  no_t7: '家の外の控え：T7 が見えなかったので、控えを取れていません',
  stopped_t7_gone: '家の外の控え：途中で T7 が見えなくなり、続きを取れていません',
  done_with_errors: '家の外の控え：上げられなかった物があります（次の夜にもう一度試します）。続く時は Claude Code に調べてもらってください',
};
const MIRROR_SAY = {
  stopped_disk_full: '控えのハードディスクがいっぱいです',
  several_disks: '控え用の印のあるハードディスクが 2 つつながっています。片方を外してください',
  no_t7: 'ハードディスクの控え：T7 が見えなかったので、控えを取れていません',
  attach_failed: '控えのハードディスクをつなぎ直せませんでした。線を挿し直してください',
  no_marker: '控えのハードディスクに控え用の印が見つかりません',
  failed: 'ハードディスクの控え：昨夜は失敗しました',
  done_with_errors: 'ハードディスクの控え：写せなかった物があります。続く時は Claude Code に調べてもらってください',
};

export function backupsView(config, now = Date.now()) {
  const st = config?.backups?.state;
  if (typeof st !== 'string' || !st.startsWith('/')) return undefined;
  const attention = [];
  const out = {};
  const o = read(path.join(st, 'offsite', 'status.json'));
  if (o) {
    const a = age(o.at, now);
    const ex = o.excluded && typeof o.excluded === 'object' ? o.excluded : {};
    out.offsite = { place: 'Dropbox アプリ/EN-AI-Output/Mac mini控え', status: code(o.status), age_min: a, uploaded: num(o.uploaded), updated: num(o.updated), unchanged: num(o.unchanged), total_gib: num(o.total_gib, null), limit_gib: num(o.limit_gib, null), percent: num(o.percent, null), held_back: { secret: num(ex.secret_name) + num(ex.secret_content), cannot_check: num(ex.cannot_check) + num(ex.name_refused), heavy_or_other_kind: num(ex.kind_not_listed) + num(ex.too_large) }, only_in_backup: num(o.only_in_backup) };
    if (Object.hasOwn(OFFSITE_SAY, o.status)) attention.push(OFFSITE_SAY[o.status]);
    else if (o.near_limit === true && num(o.percent, null) !== null) attention.push(`家の外の控え：決めた上限の ${num(o.percent)}% まで使っています（上限 ${num(o.limit_gib)}GB）`);
    if (a !== null && a > OLD_MIN) attention.push('家の外の控え：1 日半以上動いていません');
  } else out.offsite = { status: 'not_run_yet' };
  const m = read(path.join(st, 't7-mirror', 'status.json'));
  if (m) {
    const a = age(m.at, now);
    out.hard_disk = { status: code(m.status), age_min: a, ...(m.copied !== undefined ? { copied: num(m.copied), updated: num(m.updated), unchanged: num(m.unchanged) } : {}), ...(m.disk_detach ? { detached: m.disk_detach === 'detached' } : {}) };
    if (Object.hasOwn(MIRROR_SAY, m.status)) attention.push(MIRROR_SAY[m.status]);
    if (m.disk_detach && m.disk_detach !== 'detached') attention.push('控えのハードディスクを取り外せませんでした（使用中など）。つながったままです。次の夜にもう一度外します');
    if (['failed', 'locked'].includes(m.offsite) && !attention.some((x) => x.startsWith('家の外の控え'))) attention.push('家の外の控え：昨夜は動けませんでした。続く時は Claude Code に調べてもらってください'); // offsite の status.json が書けなかった時も気づく（独立検品 M1）
    if (m.offsite === 'timeout') attention.push('家の外の控え：時間がかかりすぎて途中で止めました（続きは次の夜）');
    if (a !== null && a > OLD_MIN) attention.push('ハードディスクの控え：1 日半以上動いていません');
  } else out.hard_disk = { status: 'not_run_yet' };
  out.attention = attention;
  out.how_to_read = 'attention = tell the human these lines as they are. hard_disk.status no_disk = no backup disk is connected (normal until the human buys one).';
  return out;
}
