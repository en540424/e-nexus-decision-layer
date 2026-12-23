/**
 * 実行役の home の中の記録：plan・1 回だけの印・実行の結果・控え（docs/repair.md §4・§5）。
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { canonical } from '../task-hub/envelope.mjs';
import { createExclusive, fail, readJson, sha256hex, writeAtomic } from './util.mjs';

export const PLAN_ID_RE = /^fx-[0-9a-f]{40}$/;
export const PLAN_TTL_MS = 24 * 3_600_000;
export const PLAN_KEEP = 30;
const SNAPSHOT_KEEP = 20;

export const planId = (plan) => `fx-${sha256hex(canonical(plan)).slice(0, 40)}`;
export const hexOf = (id) => id.slice(3);
const planPath = (deps, id) => join(deps.homeDir, 'plans', `${id}.json`);

function listPlans(deps) {
  return readdirSync(join(deps.homeDir, 'plans')).filter((n) => /^fx-[0-9a-f]{40}\.json$/.test(n))
    .map((n) => ({ path: join(deps.homeDir, 'plans', n), at: Date.parse(readJson(join(deps.homeDir, 'plans', n))?.made_at) || 0 }))
    .sort((a, b) => b.at - a.at);
}
/** 作り直せる物だけを捨てる（古い物から）。lock の中で呼ぶ */
export function savePlan(deps, plan) {
  listPlans(deps).forEach((p, i) => { if (i >= PLAN_KEEP - 1 || deps.now() - p.at > PLAN_TTL_MS) unlinkSync(p.path); });
  const id = planId(plan);
  writeAtomic(planPath(deps, id), plan);
  return id;
}
/** id は中身から作り直して確かめる（file を書き換えても別の物は動かない） */
export function loadPlan(deps, id) {
  if (!PLAN_ID_RE.test(id)) fail('bad_params');
  const plan = readJson(planPath(deps, id));
  if (!plan) fail('plan_not_found');
  if (planId(plan) !== id) fail('plan_tampered');
  return plan;
}

const usedPath = (deps, name) => join(deps.homeDir, 'used', name);
/** 同じ承認（nonce）でも同じ plan でも 2 回は動かない。失敗しても印は戻さない */
export function consume(deps, nonce, id) {
  const at = new Date(deps.now()).toISOString();
  if (!createExclusive(usedPath(deps, `n-${nonce}`), at)) fail('approval_used');
  if (!createExclusive(usedPath(deps, `p-${hexOf(id)}`), at)) fail('approval_used');
}
export const wasConsumed = (deps, id) => existsSync(usedPath(deps, `p-${hexOf(id)}`));

export const jobPath = (deps, id) => join(deps.homeDir, 'jobs', `${hexOf(id)}.json`);
const runPath = (deps, id) => join(deps.homeDir, 'runs', `${hexOf(id)}.json`);
export const writeRun = (deps, record) => writeAtomic(runPath(deps, record.plan), record);
export const readRun = (deps, id) => readJson(runPath(deps, id));
export const setLast = (deps, id) => writeAtomic(join(deps.homeDir, 'runs', 'last.json'), { plan: id });
export function lastRun(deps) {
  const id = readJson(join(deps.homeDir, 'runs', 'last.json'))?.plan;
  return PLAN_ID_RE.test(id ?? '') ? readRun(deps, id) : null;
}

const SNAPSHOT_RE = /^snap-\d{13}-[0-9a-f]{12}\.json$/;
export function writeSnapshot(deps, list, label) {
  const name = `snap-${String(deps.now()).padStart(13, '0')}-${randomBytes(6).toString('hex')}.json`;
  writeAtomic(join(deps.homeDir, 'snapshots', name), { label: String(label), workflows: list });
  const keep = rollbackTarget(deps);
  readdirSync(join(deps.homeDir, 'snapshots')).filter((n) => SNAPSHOT_RE.test(n) && n !== keep).sort().reverse().slice(SNAPSHOT_KEEP)
    .forEach((n) => unlinkSync(join(deps.homeDir, 'snapshots', n)));
  return name;
}
/** 控えを取った時刻（名前に入っている） */
export const snapshotTime = (name) => (SNAPSHOT_RE.test(name ?? '') ? Number(name.slice(5, 18)) : NaN);
export function readSnapshot(deps, name) {
  if (!SNAPSHOT_RE.test(name ?? '')) fail('no_snapshot');
  const s = readJson(join(deps.homeDir, 'snapshots', name));
  if (!s) fail('no_snapshot');
  return s.workflows;
}
/** 「前の状態へ戻す」が使う控え＝最後に成功した書き込みの直前の物 */
export const setRollbackTarget = (deps, name) => writeAtomic(join(deps.homeDir, 'snapshots', 'target.json'), { name });
export function rollbackTarget(deps) {
  return readJson(join(deps.homeDir, 'snapshots', 'target.json'))?.name ?? null;
}

/** code と id だけ（値・path・文は書かない） */
export function logEvent(deps, event) {
  try { appendFileSync(join(deps.homeDir, 'log', 'events.jsonl'), `${JSON.stringify({ at: new Date(deps.now()).toISOString(), ...event })}\n`, { mode: 0o600 }); } catch { /* 記録できなくても断る・実行は変えない */ }
}
/** 全部の差分などの詳しい記録は実行役の home に残すだけ */
export const writeDetail = (deps, id, value) => writeAtomic(join(deps.homeDir, 'log', `phone-${hexOf(id)}.json`), value);
