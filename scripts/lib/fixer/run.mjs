/**
 * run と last（docs/repair.md §4・§5）。呼び出し元を信じず、承認を自分で確かめてから 1 回だけ動かす。
 * 本体は切り離した子 process で動かす（親＝SSH や Task Hub が止まっても途中で止まらない）。
 */
import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { parseApprovalBody } from '../task-hub/card-approval.mjs';
import { canonical } from '../task-hub/envelope.mjs';
import { verifyApprovalEsig } from '../task-hub/wire.mjs';
import { buildCard, cardFits } from './card.mjs';
import { loadCatalog, loadPolicy, loadPublicKey, prepareHome } from './env.mjs';
import { acquireLock, inheritLock, lockOwner, releaseLock, takeOverLock } from './lock.mjs';
import { loadPhone } from './phone.mjs';
import { ACTIONS, phonePlanNow, vpsPlan } from './plan.mjs';
import { composeSay, VPS_CODE_SAY } from './say.mjs';
import { VPS_ACTIONS, vpsCall } from './ssh.mjs';
import {
  consume, hexOf, jobPath, lastRun, loadPlan, PLAN_ID_RE, PLAN_TTL_MS, readRun, readSnapshot, setLast, setRollbackTarget, wasConsumed, writeDetail, writeRun, writeSnapshot,
} from './store.mjs';
import { CODE_RE, createExclusive, fail, FixerError, isPlain, pidAlive, readJson, tame, writeAtomic } from './util.mjs';

const FUTURE_SKEW_MS = 5 * 60_000;
const MAX_TTL_MIN = 120;
const START_GRACE_MS = 30_000;
const PROOF_KEYS = ['body', 'channel', 'esig', 'nonce', 'received_at', 'source'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (deps) => new Date(deps.now()).toISOString();
const exactKeys = (v, keys) => isPlain(v) && Object.keys(v).sort().join(',') === keys.join(',');

/** §5 の 1〜5：誰が・何を承認したか。どれも通信しない */
function verifyApproval(deps, task, proof) {
  if (!exactKeys(task, ['business', 'intent', 'params', 'source'])) fail('bad_task');
  if (!isPlain(proof)) fail('bad_proof');
  if (!exactKeys(proof, PROOF_KEYS)) fail(exactKeys(proof, PROOF_KEYS.filter((k) => k !== 'esig')) ? 'approval_not_signed' : 'bad_proof');
  if (task.intent !== 'fix.run') fail('not_fix_run');
  const p = task.params;
  if (!exactKeys(p, ['action', 'plan', 'say']) || !ACTIONS.includes(p.action) || typeof p.plan !== 'string' || !PLAN_ID_RE.test(p.plan) || !Array.isArray(p.say) || !p.say.every((l) => typeof l === 'string')) fail('bad_params');
  if (typeof task.source !== 'string' || proof.source !== task.source) fail('source_mismatch');
  const policy = loadPolicy(deps);
  if (!policy.sources.includes(task.source)) fail('source_not_allowed');
  if (!policy.channels.includes(proof.channel)) fail('channel_not_allowed');
  if (!policy.businesses.includes(task.business)) fail('business_not_allowed');
  const parsed = typeof proof.body === 'string' ? parseApprovalBody(proof.body) : { ok: false };
  if (!parsed.ok) fail('bad_body');
  if (parsed.body.task_ref !== `fix-${hexOf(p.plan)}`) fail('task_ref_mismatch');

  if (!verifyApprovalEsig(loadPublicKey(deps), proof)) fail('bad_signature');

  const catalog = loadCatalog(deps);
  const ttl = Math.min(catalog.intents['fix.run'].approval_ttl_minutes ?? MAX_TTL_MIN, MAX_TTL_MIN) * 60_000;
  if (proof.received_at > deps.now() + FUTURE_SKEW_MS) fail('approval_future');
  if (!(deps.now() - proof.received_at < ttl)) fail('approval_expired');
  if (parsed.body.decision !== 'approve') fail('not_approved');

  if (!cardFits(task, catalog)) fail('card_mismatch');
  const card = buildCard(task, catalog);
  if (parsed.body.confirm_code !== card.confirm) fail('confirm_mismatch');
  if (parsed.body.card !== card.text) fail('card_mismatch');
}

/** §5 の 6：保存した plan が、承認した中身と同じで新しい */
function verifyPlan(deps, params) {
  const plan = loadPlan(deps, params.plan);
  if (plan.action !== params.action || canonical(plan.say) !== canonical(params.say)) fail('plan_mismatch');
  const age = deps.now() - Date.parse(plan.made_at);
  if (!(age >= -FUTURE_SKEW_MS && age < PLAN_TTL_MS)) fail('plan_expired');
  return plan;
}

/** §5 の 7：対象が plan の時と同じか。違えば承認を使わずに断る */
async function verifyTarget(deps, plan) {
  if (plan.action === 'selftest') return;
  if (VPS_ACTIONS.includes(plan.action)) {
    const now = await vpsPlan(deps, plan.action);
    if (plan.target.verdict !== 'healthy' && now.status.verdict === 'healthy') fail('already_ok', { say: ['今は正常に動いているので、何もしませんでした'] });
    if (now.fingerprint !== plan.target.fingerprint) fail('state_changed');
    return;
  }
  const { stored, snapshot } = plan.target;
  const { allow } = await loadPhone(deps);
  if (!(stored.allow?.workflowNames ?? allow.workflowNames).every((n) => allow.workflowNames.includes(n))) fail('state_changed');
  let now;
  try {
    now = (await phonePlanNow(deps, plan.action, { templates: { manifest: stored.manifest, templates: stored.templates, overrides: stored.overrides }, snapshotName: snapshot })).stored;
  } catch (e) {
    if (!(e instanceof FixerError)) throw e;
    if (e.code === 'no_changes') fail('already_ok');
    if (['auth', 'n8n_unreachable', 'engine_error', 'relay_refused', 'no_snapshot', 'phone_not_configured'].includes(e.code)) throw e;
    fail('state_changed');
  }
  // 作った時刻のほかは、書き込む本体の指紋まで全部同じ
  const key = (s) => canonical({ ...s, createdAt: null, allow: null });
  if (key(now) !== key(stored)) fail('state_changed');
}

/** 期限内に確かめ切れなければ、承認を使わずに断る（呼んだ側が諦めた後で動き出さない） */
async function verifyTargetInTime(deps, plan) {
  const abort = new AbortController();
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => { abort.abort(); reject(new FixerError('check_timeout')); }, deps.checkMs); });
  try {
    await Promise.race([verifyTarget({ ...deps, signal: abort.signal }, plan), late]);
  } catch (e) {
    if (!abort.signal.aborted) throw e;
  } finally { clearTimeout(timer); }
  if (abort.signal.aborted) fail('check_timeout');
}

export const publicRecord = ({ plan, action, state, code, started_at, finished_at, lines }) => ({ plan, action, state, code, started_at, finished_at, lines });

/** running のまま子が死んでいれば、失敗（interrupted）にする。「終わった」にはしない */
function settle(deps, record) {
  if (!record || record.state !== 'running' || record.detached) return record;
  const alive = record.pid ? pidAlive(record.pid) && lockOwner(deps) === record.pid : deps.now() - Date.parse(record.started_at) < START_GRACE_MS;
  if (alive) return record;
  const again = readRun(deps, record.plan); // 見ている間に子が書き終えた場合
  if (again.state !== 'running' || again.detached) return again;
  const done = { ...again, state: 'failed', code: 'interrupted', finished_at: iso(deps), lines: ['途中で止まった。どこまで進んだかは分からないので、今の様子を確かめる'] };
  writeRun(deps, done);
  return done;
}

export async function opRun(deps, req) {
  if (!exactKeys(req, ['op', 'proof', 'task'])) fail('bad_request');
  const { task, proof } = req;
  const answerBy = Date.now() + deps.waitMs; // 検査の時間も含める（呼んだ側の時間切れより先に返す）
  verifyApproval(deps, task, proof);
  if (!acquireLock(deps)) fail('busy');
  let handedOver = false;
  try {
    const plan = verifyPlan(deps, task.params);
    await verifyTargetInTime(deps, plan);
    const id = task.params.plan;
    consume(deps, proof.nonce, id);
    const record = { plan: id, action: plan.action, state: 'running', code: 'running', started_at: iso(deps), finished_at: null, lines: [], pid: null };
    writeAtomic(jobPath(deps, id), { plan: id, parent: process.pid });
    writeRun(deps, record);
    setLast(deps, id);
    const log = openSync(join(deps.homeDir, 'log', 'child.log'), 'a', 0o600);
    let child;
    let exited = false;
    try {
      const [cmd, ...args] = deps.childCommand;
      child = spawn(cmd, [...args, id], { detached: true, stdio: ['ignore', log, log], cwd: '/', env: { HOME: deps.homeDir, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' } });
      child.on('exit', () => { exited = true; });
      child.on('error', () => { exited = true; });
    } finally { closeSync(log); }
    handedOver = true;
    // すぐに子の pid を lock に書く（この後で親が殺されても、lock は生きている子の物のまま）
    if (child.pid && lockOwner(deps) === process.pid) takeOverLock(deps, child.pid);
    let now = record;
    while (Date.now() < answerBy) {
      now = readRun(deps, id);
      if (now.state !== 'running' || now.detached || exited) break;
      await sleep(50);
    }
    child.unref();
    now = readRun(deps, id);
    if (exited) {
      releaseLock(deps); // 子が起こせなかった・返す前に落ちた時の lock を残さない
      if (child.pid) releaseLock(deps, child.pid);
      if (now.state === 'running' && !now.detached) now = settle(deps, { ...now, pid: now.pid ?? -1 });
    }
    return reply(now);
  } finally { if (!handedOver) releaseLock(deps); }
}

const reply = (r) => ({ ok: r.state !== 'failed', code: r.state === 'failed' ? r.code : r.state, result: publicRecord(r) });

/* ---------------------------------------------------------------- 子 process */

const vpsLines = (v) => (Array.isArray(v) ? v.slice(0, 60).filter((l) => typeof l === 'string').map((l) => tame(l)) : []);
const failedAs = (code, lines) => ({ state: 'failed', code: CODE_RE.test(code ?? '') && code !== 'done' && code !== 'running' ? code : 'failed', lines });
/** VPS の失敗。人が次にすることが変わる code は、実行役の文を最後に足す（Task Hub は後ろの行を見せる） */
function vpsFailed(v, head) {
  const code = ['start_failed', 'bind_address_missing'].find((c) => c === v.code || c === v.reason) ?? v.code;
  return failedAs(code, [head, ...vpsLines(v.lines), ...(Object.hasOwn(VPS_CODE_SAY, code) ? composeSay([VPS_CODE_SAY[code]]) : [])]);
}

/** VPS の job の返事を、結果にする。まだ分からなければ null */
export async function vpsJob(deps, id) {
  const j = await vpsCall(deps, 'job', hexOf(id));
  if (!j.ok && !['running', 'done', 'failed'].includes(j.state)) return { unknown: true };
  if (j.state === 'done' && j.ok) return { state: 'done', code: 'done', lines: ['直しが終わった', ...vpsLines(j.lines)] };
  if (j.state === 'failed') return vpsFailed(j, '直しは失敗した');
  if (j.state === 'running') return { state: 'running' };
  return { unknown: true };
}

async function runVps(deps, id, plan) {
  let first = null;
  let why = 'ssh_failed';
  try { first = await vpsCall(deps, 'run', plan.action, plan.target.fingerprint, hexOf(id), plan.target.verdict === 'healthy' ? 'up' : 'down'); } catch (e) { why = e.code ?? why; }
  if (first?.ok && first.code === 'done') return { state: 'done', code: 'done', lines: ['直しが終わった', ...vpsLines(first.lines)] };
  if (first && first.code !== 'running') return vpsFailed(first, '直しは行われなかった、または失敗した');
  // SSH が切れても VPS の仕事は続くので、job を聞きに行く
  const until = Date.now() + deps.pollMaxMs;
  let seenRunning = first !== null;
  while (Date.now() < until) {
    await sleep(deps.pollMs);
    let j;
    try { j = await vpsJob(deps, id); } catch { continue; }
    if (j.state === 'done' || j.state === 'failed') return j;
    if (j.state === 'running') seenRunning = true;
    else if (!seenRunning) return failedAs(why, ['直しの命令は VPS に届かなかった']);
  }
  return seenRunning
    ? { state: 'running', code: 'running', detached: 'vps', lines: ['VPS の側でまだ動いている。あとで結果を見る'] }
    : failedAs('result_unknown', ['結果が分からない。今の様子を確かめる']);
}

async function runPhone(deps, id, plan) {
  const { engine, api } = await loadPhone(deps, { write: true });
  const args = { api, stored: plan.target.stored, writeSnapshot: async (list, label) => writeSnapshot(deps, list, label), now: deps.now() };
  const r = plan.action === 'phone.deploy'
    ? await engine.phoneApply(args)
    : await engine.phoneRollbackApply({ ...args, snapshot: readSnapshot(deps, plan.target.snapshot) });
  writeDetail(deps, id, r);
  const lines = vpsLines(r.say);
  if (!r.ok) return failedAs(r.code, lines);
  if (typeof r.record?.snapshot === 'string') setRollbackTarget(deps, r.record.snapshot);
  return { state: 'done', code: 'done', lines };
}

export async function runChild(deps, id) {
  prepareHome(deps);
  if (!PLAN_ID_RE.test(id ?? '')) return;
  const job = readJson(jobPath(deps, id));
  // 承認を使った後の仕事だけを、1 回だけ
  if (job?.plan !== id || !wasConsumed(deps, id) || !createExclusive(`${jobPath(deps, id)}.started`, {})) return;
  process.on('SIGHUP', () => {});
  process.on('SIGPIPE', () => {});
  const inherited = await inheritLock(deps, job.parent);
  const base = readRun(deps, id);
  if (!inherited) {
    // lock が別の実行の物＝何もしない
    if (base.state === 'running') writeRun(deps, { ...base, state: 'failed', code: 'interrupted', finished_at: iso(deps), lines: ['始める前に別の直しが始まったので、何もしなかった'] });
    return;
  }
  try {
    if (base.state !== 'running') return; // 始める前に「途中で止まった」と記録された物は動かさない
    writeRun(deps, { ...base, pid: process.pid });
    let out;
    try {
      const plan = loadPlan(deps, id);
      if (plan.action === 'selftest') out = { state: 'done', code: 'done', lines: ['承認の道は通った。何も変えていない'] };
      else out = VPS_ACTIONS.includes(plan.action) ? await runVps(deps, id, plan) : await runPhone(deps, id, plan);
    } catch (e) {
      out = failedAs(e instanceof FixerError ? e.code : 'failed', ['実行の途中で失敗した。今の様子を確かめる']);
    }
    writeRun(deps, { ...base, ...out, pid: process.pid, finished_at: out.state === 'running' ? null : iso(deps) });
  } finally { releaseLock(deps); }
}

export async function opLast(deps, req) {
  if (!exactKeys(req, ['op'])) fail('bad_request');
  let record = settle(deps, lastRun(deps));
  if (!record) return { ok: true, code: 'none', result: null };
  if (VPS_ACTIONS.includes(record.action) && (record.detached === 'vps' || record.code === 'interrupted')) {
    let j = null;
    try { j = await vpsJob(deps, record.plan); } catch { /* 今は聞けない */ }
    if (record.state === 'running' && (j?.state === 'done' || j?.state === 'failed')) {
      record = { ...record, ...j, detached: undefined, finished_at: iso(deps) };
      writeRun(deps, record);
    } else if (record.code === 'interrupted' && j?.state) {
      // 実行役の側が途中で止まった事実は変えない。VPS の記録は添えるだけ
      record = { ...record, lines: [...record.lines, `VPS の側の記録: ${{ done: '終わった', failed: '失敗', running: '実行中' }[j.state]}`] };
    }
  }
  return { ok: true, code: 'ok', result: publicRecord(record) };
}
