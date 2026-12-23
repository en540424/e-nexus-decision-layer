/**
 * 決まった直しの 3 つの handler（2026-12-23・docs/repair.md §9・§12）。変える力はここには無い：調べ・plan・実行はどれも別ユーザーの実行役（fix-client.mjs）がする。
 *
 *   fix.check   読むだけ。部分ごとに独立（1 つ失敗しても他は出す）
 *   fix.prepare plan を作り、承認待ちの fix.run を Task Hub が自分で作る（カードの文が実行役の物と同じ時だけ）
 *   fix.run     承認の封の原文（proof）を添えて実行役に渡す。実行役が自分で全部を確かめる
 *
 * 結果の say は技術者でない人が読む日本語、next は依頼元の LLM への指示。失敗はすべて expected（Task Hub の連続失敗に数えない・再試行しない）。
 */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { approvalCard, cardTooLong } from './approval-card.mjs';
import { FIX_RUN_INTENT } from './approval.mjs';
import { canonical, contentDigest, parseEnvelope } from './envelope.mjs';
import { createFixClient } from './fix-client.mjs';
import { fail } from './handler-error.mjs';
import { submitInternal } from './intake.mjs';
import { createPolicy } from './policy.mjs';
import { readSmallFile } from './safe-read.mjs';
import { HUMAN_SOURCE } from './store.mjs';

const FAIL = Object.freeze({ retryable: false, expected: true });
/** 実行役を呼べていない・返事が読めない（plan の「断り」とは違う） */
const BROKEN = new Set(['fixer_not_installed', 'fixer_timeout', 'fixer_reply_invalid', 'failed', 'kit_too_large']);
const RESULT_DETAIL_MAX = 6000;
/** fix.run の時間切れの後に last を聞くための、handler の残り時間の余白と下限 */
const LAST_MARGIN_MS = 2_000;
const LAST_MIN_MS = 1_000;
/** 人が見比べる短い ID（plan の fx- の後の 8 桁） */
const shortId = (plan) => (typeof plan === 'string' && /^fx-[0-9a-f]{8}/.test(plan) ? plan.slice(3, 11) : '不明');
/** 開始の時刻（日本時間の 月日 時分） */
function jst(at) {
  const ms = typeof at === 'string' ? Date.parse(at) : NaN;
  if (!Number.isFinite(ms)) return '時刻不明';
  const d = new Date(ms + 9 * 3_600_000);
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${d.getUTCHours()}時${String(d.getUTCMinutes()).padStart(2, '0')}分`;
}
const otherPlanJa = (id) => `fix.check {"what":"last"} の ID が ${id} でなければ、この承認の直しは動いていません。`;
const otherPlanEn = (id) => `This approval's repair ID is ${id}: if fix.check {"what":"last"} shows a different ID, this approval did NOT run.`;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const lines = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === 'string' && s).slice(0, 30).map((s) => [...s].slice(0, 200).join('')) : []);

// ─── 電話 AI のひな形（kit の clone から読むだけ）───

const KIT_FILE_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,80}\.json$/;

/** kit の中の 1 file。途中も含めて symlink を辿らない（realpath が指定どおりの場所でなければ断る） */
function readKitJson(root, rel, maxBytes) {
  const file = path.join(root, ...rel);
  try {
    if (realpathSync(file) !== file) throw new Error('symlink');
    return JSON.parse(readSmallFile(file, maxBytes));
  } catch { throw fail('kit_unreadable', FAIL); }
}

/** { manifest, templates: { <workflow の名前>: JSON }, overrides } */
export function readPhoneTemplates(config) {
  const dir = config?.fix?.kit_dir;
  if (!dir) throw fail('kit_not_configured', FAIL);
  let root;
  try { root = realpathSync(dir); } catch { throw fail('kit_unreadable', FAIL); }
  const manifest = readKitJson(root, ['n8n', 'generated', 'manifest.json'], 64 * 1024);
  const list = manifest?.workflows;
  if (!Array.isArray(list) || !list.length || list.length > 10) throw fail('kit_manifest_invalid', FAIL);
  const templates = {};
  for (const w of list) {
    if (typeof w?.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,80}$/.test(w.name) || typeof w.file !== 'string' || !KIT_FILE_RE.test(w.file)) throw fail('kit_manifest_invalid', FAIL);
    templates[w.name] = readKitJson(root, ['n8n', 'generated', w.file], 1024 * 1024);
  }
  return { manifest, templates, overrides: readKitJson(root, ['n8n', 'config', 'overrides.json'], 64 * 1024) };
}

// ─── fix.check の文 ───

const VERDICT_JA = Object.freeze({
  healthy: 'n8n は正常です（応答があります）。',
  unbound: 'n8n は動いていますが、つなぎ口が開いていません（外から使えない状態です）。',
  blocked: 'n8n は動いていますが、通信がふさがれていて届きません。',
  notready: 'n8n は起動していますが、まだ応答しません。',
  missing: 'n8n の本体（箱）が見つかりません。これはカードでは直せないので、Claude Code で調べる必要があります。',
});
const STATE_JA = Object.freeze({ running: '実行中', done: '終わりました', failed: '失敗しました' });
const WHY_JA = Object.freeze({
  fixer_not_installed: '実行役がまだ入っていません', fixer_timeout: '時間内に返事がありませんでした', fixer_reply_invalid: '返事が読めませんでした',
  phone_not_configured: '電話 AI の道がまだ準備されていません',
  kit_not_configured: '電話 AI のひな形の場所が設定されていません', kit_unreadable: '電話 AI のひな形を読めませんでした',
});

function vpsSay(r) {
  const say = [VERDICT_JA[r?.verdict] ?? 'n8n の状態を判定できませんでした。'];
  const down = isPlain(r?.outside) ? Object.entries(r.outside).filter(([, v]) => v === false).map(([k]) => k) : [];
  if (down.length) say.push(`VPS から外へつながらない先があります：${down.join('・')}`);
  if (Number.isInteger(r?.container?.restarts) && r.container.restarts > 0) say.push(`n8n は ${r.container.restarts} 回起動し直しています。`);
  if (typeof r?.disk_free_gb === 'number') say.push(`VPS の空き：disk ${r.disk_free_gb} GB${typeof r.mem_free_mb === 'number' ? `・メモリ ${r.mem_free_mb} MB` : ''}`);
  return say;
}

const linesSay = (title, r, empty) => {
  const own = lines(r?.say).length ? lines(r.say) : lines(r?.lines);
  return own.length ? [`${title}（新しい方の一部）：`, ...own.slice(-8)] : [empty];
};

function lastSay(r) {
  if (!STATE_JA[r?.state]) return ['直しを実行した記録はありません。'];
  // いつのどの直しかを必ず言う（何日も前の「終わりました」を、今の承認の結果と読ませない）
  return [`最後の直し（${typeof r.action === 'string' ? r.action : '不明'}・ID ${shortId(r.plan)}・${jst(r.started_at)} 開始）：${STATE_JA[r.state]}`, ...lines(r.lines).slice(-6)];
}

/** VPS の failures：{ hours, failures: [{ workflow, node, status, code, at }], unread } */
function failuresSay(r) {
  if (!Array.isArray(r?.failures)) return ['失敗した実行を読めませんでした。'];
  const rows = r.failures.slice(0, 5).map((f) => `${f?.at ?? '時刻不明'} ${f?.workflow ?? '不明'}／${f?.node ?? '工程不明'}：${f?.code ?? f?.status ?? '理由不明'}`);
  const unread = r.unread ? [`読めなかった実行が ${r.unread} 件あります。`] : [];
  if (!rows.length) return ['直近 24 時間に、失敗した実行は見つかりませんでした。', ...unread];
  return [`直近 24 時間の失敗は ${r.failures.length} 件です（新しい順の一部）：`, ...rows, ...unread];
}

/** 実行役の phone（kit の phoneProbe）：{ ok, problems: [文] } */
function probeSay(r) {
  if (lines(r?.problems).length) return ['電話 AI で気になる点があります：', ...lines(r.problems).slice(0, 8)];
  if (Array.isArray(r?.problems) && r.ok === true) return ['電話 AI の流れは動いています（問題は見つかりませんでした）。'];
  return ['電話 AI の状態は判定できませんでした。'];
}

/** 実行役の drift（kit の phoneDrift）：{ ok, drift, count, say: [文] } */
function driftSay(r) {
  if (lines(r?.say).length) return lines(r.say).slice(0, 10);
  if (typeof r?.drift !== 'boolean') return ['電話 AI の本番とひな形の違いは判定できませんでした。'];
  return [r.drift ? `電話 AI の本番とひな形に違いがあります（流れ ${Number(r.count) || 0} 本）。` : '電話 AI の本番はひな形と同じです。'];
}

const PARTS = Object.freeze({
  vps: { label: 'n8n（VPS）', request: () => ({ op: 'check', what: 'vps' }), say: vpsSay },
  logs: { label: 'n8n のログ', request: () => ({ op: 'check', what: 'logs' }), say: (r) => linesSay('n8n のログ', r, 'n8n のログに出す行はありません。') },
  failures: { label: '失敗した実行', request: () => ({ op: 'check', what: 'failures' }), say: failuresSay },
  last: { label: '最後の直し', request: () => ({ op: 'last' }), say: lastSay },
  phone: { label: '電話 AI', request: () => ({ op: 'check', what: 'phone' }), say: probeSay },
  drift: { label: '電話 AI の差', request: (config) => ({ op: 'check', what: 'drift', templates: readPhoneTemplates(config) }), say: driftSay },
});
const WHAT = Object.freeze({ all: ['vps', 'last', 'phone', 'drift'], vps: ['vps'], logs: ['logs'], failures: ['failures'], phone: ['phone', 'drift'], last: ['last'] });

function checkNext(parts) {
  const v = parts.vps;
  // missing は VPS の plan が断る（カードを作れない）
  if (v?.ok && v.detail?.verdict === 'missing') return 'The n8n container is missing: no repair card can be made for this. Do not submit fix.prepare. Tell the human it has to be investigated with Claude Code.';
  if (v?.ok && v.detail?.verdict && v.detail.verdict !== 'healthy') return 'n8n is not healthy. Tell the human in Japanese and offer to prepare a repair: submit fix.prepare {"action":"n8n.restart"} (use "n8n.recreate" if a restart does not help). Nothing changes until the human approves the card.';
  if (v && !v.ok) return 'The VPS could not be checked. Do not claim it is healthy. Report the say lines to the human.';
  if (parts.last?.ok && parts.last.detail?.state === 'running') return 'A repair is still running. Do not say it is done; check again later with fix.check {"what":"last"}.';
  return 'Report the say lines to the human in Japanese. Do not claim anything that they do not say.';
}

async function runCheck(client, { task, config, signal }) {
  const what = task.params?.what ?? 'all';
  const names = WHAT[what];
  if (!names) throw fail('params_invalid', FAIL);
  const got = await Promise.all(names.map(async (name) => {
    let request;
    try { request = PARTS[name].request(config); } catch (e) { return [name, { ok: false, code: e?.code ?? 'failed' }]; }
    const r = await client.call(request, { signal });
    // privateDetail（全部の差分）は実行役の記録に残す物＝依頼元へは出さない（二重の守り）
    const { privateDetail: _private, ...detail } = isPlain(r.result) ? r.result : {};
    return [name, { ok: r.ok === true, code: r.code, detail: isPlain(r.result) ? detail : r.result ?? null }];
  }));
  const parts = Object.fromEntries(got);
  // 実行役が無いのは全部の部分に共通（ひな形の未設定などの部分の理由より先に言う）
  if (got.some(([, p]) => p.code === 'fixer_not_installed')) throw fail('fixer_not_installed', FAIL);
  // 失敗でも実行役が理由の文（say・problems）を返した時は添える（電話 AI の差は「人の手順が要る」もここに来る）
  const say = got.flatMap(([name, p]) => (p.ok ? PARTS[name].say(p.detail) : [`${PARTS[name].label}：確かめられませんでした（${WHY_JA[p.code] ?? p.code}）。`, ...[...lines(p.detail?.say), ...lines(p.detail?.problems)].slice(0, 5)])).slice(0, 30);
  const next = checkNext(parts);
  // 結果の上限（16 KiB）に収める：大きい詳細は落として say だけにする
  for (const p of Object.values(parts)) if (p.detail !== undefined && Buffer.byteLength(JSON.stringify(p.detail), 'utf8') > RESULT_DETAIL_MAX / got.length) { delete p.detail; p.detail_omitted = true; }
  return { result: { what, say, next, parts } };
}

// ─── fix.prepare ───

async function runPrepare(client, makePolicy, { task, store, config, signal, now }) {
  const action = task.params?.action;
  if (typeof action !== 'string') throw fail('params_invalid', FAIL);
  const { source, business } = task;
  // カードを押せない依頼元では作らない（端末の承認は fix.run に使えない）
  if (source === HUMAN_SOURCE) throw fail('fix_needs_card_source', FAIL);
  if (config.card_approval?.enabled !== true || !config.card_approval.sources.includes(source)) throw fail('card_approval_disabled', FAIL);
  // ひな形を送るのは deploy だけ（rollback は実行役の控えから作る。他の action に添えると実行役は bad_request）
  const templates = action === 'phone.deploy' ? readPhoneTemplates(config) : undefined;
  const r = await client.call({ op: 'plan', action, source, business, ...(templates ? { templates } : {}) }, { signal });
  const refused = (code, say) => ({
    result: {
      created: false, code, say: say.length ? say : ['直しの用意はしませんでした（何も変えていません）。'],
      next: `No approval card was created and nothing changed. Tell the human the say lines in Japanese.${code === 'plan_needs_human' || code === 'human_required' ? ' This change cannot be approved by card: say that it needs the Windows procedure (the human runs it on the Windows PC). Do not retry.' : ''}`,
    },
  });
  if (!r.ok) {
    if (BROKEN.has(r.code)) throw fail(r.code, FAIL);
    return refused(r.code, lines(r.say));
  }
  if (!r.params || !r.card_sha256 || r.params.action !== action) throw fail('fixer_reply_invalid', FAIL);
  const params = r.params;
  const key = `fix-${params.plan.slice(3)}`;
  // 取り込みは NFKC などで文を整える。整えて変わる文はカードが二度と合わないので、作らない
  const parsed = parseEnvelope({ v: 1, idempotency_key: key, business, intent: FIX_RUN_INTENT, params });
  if (!parsed.ok || canonical(parsed.envelope.params) !== canonical(params)) throw fail('say_not_stable', FAIL);
  const draft = { source, business, intent: FIX_RUN_INTENT, params, class: 'human_required', content_digest: contentDigest({ source, business, intent: FIX_RUN_INTENT, params }) };
  if (cardTooLong(draft)) return refused('plan_too_large', ['変える内容が多すぎて、確認カードに全部を出せません。今までの手順で行ってください。']);
  // 実行役が作ったカードと Task Hub のカードが一字でも違えば、押しても実行されない＝版のずれを押す前に見つける
  if (createHash('sha256').update(approvalCard(draft), 'utf8').digest('hex') !== r.card_sha256) throw fail('fixer_outdated', FAIL);
  const made = await submitInternal({ source, business, intent: FIX_RUN_INTENT, params, idempotency_key: key }, { store, policy: makePolicy(config), now });
  if (!made.ok || made.state !== 'awaiting_approval') throw fail('fix_task_not_created', FAIL);
  return {
    result: {
      created: true, task_ref: key, state: made.state, say: params.say,
      next: `Call get_task_status with task_ref "${key}" and read the first lines of result.approval.card to the human aloud, verbatim, without summarizing. Call approve_task only if the human then explicitly agrees. Nothing has changed yet. The approval is valid for 2 hours.`,
    },
  };
}

// ─── fix.run ───

/** 失敗の時に依頼元へ返す 1 行（300 字まで）。ID と見分け方を先に置く＝切れるのは実行役の行だけ */
function failRun(code, id, rows = [], ran = false) {
  const head = code === 'fix_result_unknown' ? `直し ID ${id} の結果は確かめられていません。直ったと言わないこと。${otherPlanJa(id)}`
    : code === 'fix_failed' || ran ? `直し ID ${id} は失敗しました${code === 'fix_failed' ? '' : `（${code}）`}。直ったと言わないこと。${otherPlanJa(id)}`
      : `直し ID ${id} は実行されませんでした（${code}）。`;
  const tail = rows.length ? ` 実行役：${rows.join(' / ')}` : '';
  const hint = [...`${head}${tail}`.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')].join('').slice(0, 300);
  return fail(code, { ...FAIL, hint });
}
const replyRows = (result) => (lines(result?.say).length ? lines(result.say) : lines(result?.lines)).slice(-10);

/** 実行中か終わった時の結果 */
function ran(params, id, state, rows) {
  const done = state === 'done';
  const head = !done ? `まだ実行中です（直し ID ${id}）。終わったかどうかは、あとで確かめます。`
    : params.action === 'selftest' ? `試験は通りました（何も変えていません・直し ID ${id}）。` : `実行役の直しが終わりました（直し ID ${id}）。`;
  return {
    result: {
      state, done, action: params.action, plan_id: id, say: [head, ...rows],
      next: done ? 'Report the say lines in Japanese. You may confirm the current state with fix.check.'
        : `The repair is NOT finished. Do not say it is done. Check later with fix.check {"what":"last"}. ${otherPlanEn(id)}`,
    },
  };
}

async function runRepair(client, { task, signal }) {
  const startedAt = performance.now();
  const proof = task.approval?.proof;
  if (typeof proof?.esig !== 'string') throw fail('approval_not_signed', FAIL);
  const { source, business, intent, params } = task;
  const id = shortId(params.plan);
  let r = await client.call({ op: 'run', task: { source, business, intent, params }, proof }, { signal });
  if (r.code === 'fixer_timeout') {
    // 返事が来ないだけで動いているかもしれない：残りの時間で 1 回だけ last を聞き、この plan の記録の時だけ使う
    const budget = (task.timeout_ms ?? 60_000) - (performance.now() - startedAt) - LAST_MARGIN_MS;
    const last = budget >= LAST_MIN_MS ? await client.call({ op: 'last' }, { signal, timeoutMs: budget }) : null;
    const rec = last?.ok && last.result?.plan === params.plan ? last.result : null;
    if (rec?.state === 'running' || rec?.state === 'done') return ran(params, id, rec.state, replyRows(rec));
    throw failRun(rec?.state === 'failed' ? 'fix_failed' : 'fix_result_unknown', id, replyRows(rec));
  }
  if (r.ok && (r.code === 'done' || r.code === 'running')) return ran(params, id, r.code, replyRows(r.result));
  if (r.code === 'fixer_not_installed') throw fail(r.code, FAIL);
  // 返事が読めない：実行役の側では動いているかもしれない＝成功とも失敗とも言わない
  if (r.code === 'fixer_reply_invalid' || r.ok) throw failRun('fix_result_unknown', id);
  // 記録（result）が failed＝実行役は動かした後。「実行されませんでした」と言わない。断りの理由の文は result ではなく say に来る
  throw failRun(r.code === 'failed' || r.code === 'interrupted' ? 'fix_failed' : r.code, id, replyRows(r.result ?? r), r.result?.state === 'failed');
}

/** client・makePolicy は試験が差し替える */
export function createFixHandlers({ client = createFixClient(), makePolicy = (config) => createPolicy({ config }) } = {}) {
  return Object.freeze({
    'fix.check': { resumable: false, run: (ctx) => runCheck(client, ctx) },
    'fix.prepare': { resumable: false, run: (ctx) => runPrepare(client, makePolicy, ctx) },
    'fix.run': { resumable: false, run: (ctx) => runRepair(client, ctx) }, // 途中で止まったら二度動かさない（stopped）
  });
}

export const FIX_HANDLERS = createFixHandlers();
