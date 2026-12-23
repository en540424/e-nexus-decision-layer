/**
 * check と plan（承認なし・何も変えない。docs/repair.md §4・§12）。plan は実行役の home に保存し、enexus へは params とカードの指紋だけを返す。
 */
import { randomBytes } from 'node:crypto';
import { canonical } from '../task-hub/envelope.mjs';
import { buildCard, cardFits } from './card.mjs';
import { loadCatalog, loadPolicy } from './env.mjs';
import { acquireLock, releaseLock } from './lock.mjs';
import { loadPhone } from './phone.mjs';
import { composeSay, phoneSay, SELFTEST_SAY, VPS_CODE_SAY, vpsSay } from './say.mjs';
import { statusShape, VPS_ACTIONS, vpsCall } from './ssh.mjs';
import { planId, readSnapshot, rollbackTarget, savePlan, snapshotTime, writeDetail } from './store.mjs';
import { CODE_RE, fail, isPlain, onlyKeys, tame } from './util.mjs';

export const ACTIONS = Object.freeze(['selftest', ...VPS_ACTIONS, 'phone.deploy', 'phone.rollback']);
export const CHECKS = Object.freeze(['vps', 'logs', 'failures', 'guard', 'phone', 'drift']);
const FINGERPRINT_RE = /^[0-9a-f]{40}$/;

function vpsRefused(r) {
  const code = typeof r.code === 'string' && CODE_RE.test(r.code) ? r.code : 'vps_refused';
  fail(code, Object.hasOwn(VPS_CODE_SAY, code) ? { say: composeSay([VPS_CODE_SAY[code]]) } : {});
}

/** VPS の plan：指紋（何を直すか）と今の状態 */
export async function vpsPlan(deps, action) {
  const r = await vpsCall(deps, 'plan', action);
  if (!r.ok) vpsRefused(r);
  if (r.action !== action || typeof r.fingerprint !== 'string' || !FINGERPRINT_RE.test(r.fingerprint)) fail('ssh_bad_output');
  return { fingerprint: r.fingerprint, status: statusShape({ ...r.status, data_mb: r.status?.data_mb ?? r.data_mb }) };
}

export function checkTemplates(t) {
  if (!onlyKeys(t, ['manifest', 'templates', 'overrides']) || !isPlain(t.manifest) || !isPlain(t.templates)) fail('bad_templates');
  return { manifest: t.manifest, templates: t.templates, overrides: t.overrides ?? { values: {} } };
}

/** Task Hub は lines の後ろを「新しい方」として見せるので、VPS の新しい順を古い順にして行にする（中身は VPS が伏せ字にした物） */
const failureLines = (list) => (Array.isArray(list) ? list.filter(isPlain).map((f) => [f.at, f.workflow, f.node, f.code, f.message].filter((x) => typeof x === 'string' && x).join(' / ')).reverse() : []);

export async function opCheck(deps, req) {
  if (!onlyKeys(req, ['op', 'what', 'templates']) || !CHECKS.includes(req.what)) fail('bad_request');
  if (req.templates !== undefined && req.what !== 'drift') fail('bad_request');
  if (req.what === 'phone' || req.what === 'drift') {
    const t = req.what === 'drift' ? checkTemplates(req.templates) : null;
    const { engine, api } = await loadPhone(deps);
    // privateDetail（差分・名前）は実行役の中だけ。外へは返さない
    const { privateDetail, stored, ...r } = req.what === 'phone' ? await engine.phoneProbe({ api }) : await engine.phoneDrift({ api, ...t });
    if (privateDetail) writeDetail(deps, 'fx-drift', privateDetail);
    return { ok: r.ok === true, code: CODE_RE.test(r.code ?? '') ? r.code : 'failed', result: tame(r) };
  }
  const verb = req.what === 'vps' ? 'status' : req.what;
  const r = await vpsCall(deps, verb);
  if (!r.ok) vpsRefused(r);
  if (verb === 'status') return { ok: true, code: 'ok', result: statusShape(r) };
  return { ok: true, code: 'ok', result: tame(verb === 'failures' ? { ...r, lines: failureLines(r.failures) } : r) };
}

/** kit の失敗の code を、実行役の code にする */
const kitCode = (code) => (CODE_RE.test(code ?? '') ? code : 'failed');

/** 電話 AI の今の状態から plan を作り直す。plan の時も、run の直前の確かめも同じ道を通る */
export async function phonePlanNow(deps, action, { templates, snapshotName }) {
  const { engine, api, allow } = await loadPhone(deps);
  const r = action === 'phone.deploy'
    ? await engine.phonePlan({ api, ...templates, allow, now: deps.now() })
    : await engine.phoneRollbackPlan({ api, snapshot: readSnapshot(deps, snapshotName), allow, now: deps.now() });
  if (!r.ok) {
    if (r.privateDetail) writeDetail(deps, 'fx-refused', r.privateDetail);
    let say;
    try { say = composeSay(r.say); } catch { /* 理由の code だけ返す */ }
    fail(kitCode(r.code), say ? { say } : {});
  }
  return r;
}

async function makeTarget(deps, action, req) {
  if (action === 'selftest') return { target: null, say: SELFTEST_SAY };
  if (VPS_ACTIONS.includes(action)) {
    const p = await vpsPlan(deps, action);
    return { target: { fingerprint: p.fingerprint, verdict: p.status.verdict }, say: vpsSay(action, p.status) };
  }
  const templates = action === 'phone.deploy' ? checkTemplates(req.templates) : null;
  const snapshotName = action === 'phone.rollback' ? rollbackTarget(deps) : null;
  if (action === 'phone.rollback' && !snapshotName) fail('no_snapshot');
  const r = await phonePlanNow(deps, action, { templates, snapshotName });
  return { target: { stored: r.stored, ...(snapshotName ? { snapshot: snapshotName } : {}) }, say: phoneSay(action, r.say, snapshotName ? snapshotTime(snapshotName) : null), detail: r.privateDetail };
}

export async function opPlan(deps, req) {
  if (!onlyKeys(req, ['op', 'action', 'source', 'business', 'templates']) || !ACTIONS.includes(req.action)) fail('bad_request');
  if (req.templates !== undefined && req.action !== 'phone.deploy') fail('bad_request');
  const policy = loadPolicy(deps);
  if (!policy.sources.includes(req.source)) fail('source_not_allowed');
  if (!policy.businesses.includes(req.business)) fail('business_not_allowed');
  const catalog = loadCatalog(deps);
  if (!acquireLock(deps)) fail('busy');
  try {
    const made = await makeTarget(deps, req.action, req);
    const say = composeSay(made.say);
    // file に書いて読み直した形で id を作る（run の時に同じ id が出る）
    const plan = JSON.parse(canonical({ v: 1, action: req.action, made_at: new Date(deps.now()).toISOString(), target: made.target, say, nonce: randomBytes(16).toString('hex') }));
    const params = { action: req.action, plan: planId(plan), say };
    const task = { source: req.source, business: req.business, intent: 'fix.run', params };
    if (!cardFits(task, catalog)) fail('plan_too_large');
    const card = buildCard(task, catalog);
    savePlan(deps, plan);
    if (made.detail) writeDetail(deps, params.plan, made.detail);
    return { ok: true, code: 'planned', params, card_sha256: card.sha256 };
  } finally { releaseLock(deps); }
}
