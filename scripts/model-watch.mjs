#!/usr/bin/env node
/**
 * モデルの終了の見張り（2026-12-23・docs/model-watch.md）。読むのは公式の公開ページだけ。何も切り替えない。
 *   node scripts/model-watch.mjs run [--state <dir>] [--if-due] [--dry-run]
 *   node scripts/model-watch.mjs show [--state <dir>]
 *   node scripts/model-watch.mjs cards --store <Task Hub の dir>   切り替えの準備の承認カードを作る（config.models.card がある時だけ）
 * 出力は JSON 1 行（code）。network の失敗では落ちない（記録する）。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadSources } from './lib/model-watch/sources.mjs';
import { daysLeft, evaluate, levelOf } from './lib/model-watch/evaluate.mjs';
import { proposeSwitchCards } from './lib/model-watch/cards.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DUE_MS = 20 * 3600_000;
const RETRY_MS = 2 * 3600_000;
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };

export function isDue(status, now) {
  const at = Date.parse(status?.at ?? '');
  if (!Number.isFinite(at) || at > now + RETRY_MS) return true;
  if (status.result !== 'ok') return now - at >= RETRY_MS;
  const ok = Date.parse(status.last_ok_at ?? '');
  return !Number.isFinite(ok) || now - ok >= DUE_MS;
}

/** 5 分の回（task-hub-cycle.mjs）が聞く：config.models があり、見に行く時刻なら { state, card }。読めなければ null（休眠） */
export function modelWatchDue(store, now = Date.now()) {
  const m = readJson(path.join(store, 'config.json'))?.models;
  if (typeof m?.state !== 'string' || !m.state.startsWith('/')) return null;
  return isDue(readJson(path.join(m.state, 'model-watch', 'status.json')), now) ? { state: m.state, card: Boolean(m.card) } : null;
}

/** 読めなかった回は、前に分かった終了予定を消さない。同じ不具合が続いた回数を数える */
export function mergeStatus(prev, result, { inUse, loaded, now }) {
  const at = new Date(now).toISOString();
  const broken = new Set(Object.entries(loaded).filter(([k, v]) => v.problem && k.endsWith('_deprecations')).map(([k]) => k.split('_')[0]));
  const findings = [...result.findings];
  for (const f of Array.isArray(prev?.findings) ? prev.findings : []) {
    if (!broken.has(f.provider) || findings.some((x) => x.model === f.model && x.used_by === f.used_by)) continue;
    if (!inUse.some((u) => u.id === f.model && u.used_by === f.used_by)) continue;
    const days = daysLeft(f.shutdown_date, now);
    findings.push({ ...f, days_left: days, level: levelOf(days), stale: true });
  }
  const before = new Map((Array.isArray(prev?.problems) ? prev.problems : []).map((p) => [p.source, p.runs]));
  const problems = result.problems.map((p) => ({ ...p, runs: (before.get(p.source) ?? 0) + 1 }));
  const deps = Object.keys(loaded).filter((k) => k.endsWith('_deprecations'));
  const code = !problems.length ? 'ok' : deps.length && deps.every((k) => loaded[k].problem) ? 'failed' : 'partial';
  return {
    schema: 1, at, result: code,
    first_at: prev?.first_at ?? at,
    last_ok_at: code === 'ok' ? at : prev?.last_ok_at ?? null,
    watching: inUse.length - result.unwatched.length,
    findings, unwatched: result.unwatched, problems,
  };
}

function writeStatus(dir, status) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.status.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path.join(dir, 'status.json'));
  } finally { rmSync(tmp, { force: true }); }
}

export async function main(argv, { fetchImpl, now = Date.now(), root = ROOT } = {}) {
  const args = [...argv];
  const cmd = args.shift();
  if (cmd === 'cards') return args.length === 2 && args[0] === '--store' ? proposeSwitchCards({ dir: path.resolve(args[1]), now }) : { code: 'bad_args' };
  let state = path.join(homedir(), 'e-nexus-runtime', 'mac-runtime-state');
  let ifDue = false;
  let dry = false;
  while (args.length) {
    const a = args.shift();
    if (a === '--state' && args[0]) state = path.resolve(args.shift());
    else if (a === '--if-due') ifDue = true;
    else if (a === '--dry-run') dry = true;
    else return { code: 'bad_args' };
  }
  if (cmd !== 'run' && cmd !== 'show') return { code: 'bad_args' };
  const dir = path.join(state, 'model-watch');
  const prev = readJson(path.join(dir, 'status.json'));
  if (cmd === 'show') return prev ? { code: 'shown', status: prev } : { code: 'not_run_yet' };
  if (ifDue && !isDue(prev, now)) return { code: 'not_due' };

  const inUse = readJson(path.join(root, 'policies', 'models', 'in-use.json'))?.models;
  const successors = readJson(path.join(root, 'policies', 'models', 'successors.json'))?.models;
  if (!Array.isArray(inUse) || !inUse.length || !successors) return { code: 'bad_config' };
  const loaded = await loadSources([...new Set(inUse.map((m) => m.provider))], fetchImpl ? { fetchImpl } : {});
  const status = mergeStatus(prev, evaluate(inUse, loaded, successors, now), { inUse, loaded, now });
  if (dry) return { code: 'dry_run', status };
  try { writeStatus(dir, status); } catch { return { code: 'write_failed' }; }
  return { code: status.result, watching: status.watching, findings: status.findings.length, problems: status.problems.map((p) => `${p.source}:${p.code}`) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = await main(process.argv.slice(2));
  console.log(JSON.stringify(out));
  if (['bad_args', 'bad_config', 'write_failed', 'card_failed'].includes(out.code)) process.exitCode = 1;
}
