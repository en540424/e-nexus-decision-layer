/**
 * Task Hub の分類（2026-11-09・MA-24）。依頼を class（auto／ai_check／human_required／forbidden）に分け、Decision Layer の Gateway（executor-route）に聞いて「厳しくする方向にだけ」合成する。
 * Gateway は同じ process の SDK で呼ぶ（src/cli.mjs の gateway decide と同じ組み立て・通信なし・env は空＝EDL_ALLOW_NETWORK も環境の指定も読まない）。
 * Decision Layer は承認しない：candidate は「無人で走らせてよい候補」の読みであって許可ではない。許可は intents.json の class（人が決めた台帳）と Human の承認だけ。
 *
 * local config（repo に置かない）：{ sources: { <id>: { channels: [..], businesses: [..], intents?: [..], business_intents?: { <business>: [..] } } }, businesses: [..], hermes_inbox?, brief_path?, utc_offset_minutes? }
 * business_intents（2026-11-24）：その依頼元のその business で無人の class を保てる intent だけ（intents と同じく、外の intent は少なくとも human_required）。
 *   intents と businesses の掛け算では「e-step は読むだけ」を書けない（e-step を足すと note.record・report.morning・hermes.task も e-step で受ける）ための、business ごとの絞り
 */
import { readFileSync, statSync } from 'node:fs';
import { loadScopes } from '../dropbox/scope.mjs';
import { validateVaultConfig } from '../vault/reader.mjs';
import { validateFilesConfig } from '../files/local-files.mjs';
import { createDecisionLayerEngine, createGateway, createMemoryMeter } from '../../../src/index.mjs';
import { interpretEnvelope } from '../../../consumer-kit/node/interpret.mjs';
import { DEFAULT_MAX_PARAMS_BYTES, INTENT_RE, checkSpec, isHint } from './envelope.mjs';
import { ID_RE } from './wire.mjs';
import { budgetFacts, hermesReady, REQUEST_KINDS, routeInput } from './work-route.mjs';

export const CLASSES = Object.freeze(['auto', 'ai_check', 'human_required', 'forbidden']);
const RANK = Object.freeze({ auto: 0, ai_check: 1, human_required: 2, forbidden: 3 });
const FLAG_BOOLS = ['touches_secrets', 'paid_api', 'external_send', 'production_change', 'irreversible'];
const WORK_CENTERS = ['implementation', 'design-judgment', 'reading-comparison-audit', 'operations'];
const MODES = ['interactive', 'long-running', 'scheduled'];
const ENVS = ['dev', 'staging', 'production'];
/** Gateway に使う ID。project_id は registries/projects.json にある「この repo 自身」（kind: platform）。Task Hub はこの repo の部品なので、他の project を名乗らない */
export const GATEWAY_APPLICATION_ID = 'task-hub';
export const GATEWAY_PROJECT_ID = 'e-nexus-decision-layer';
const GATEWAY_TIMEOUT_MS = 15_000;
const DEFAULT_CATALOG = new URL('../../../policies/task-hub/intents.json', import.meta.url);
const DEFAULT_FLAGS = Object.freeze({ work_center: 'operations', execution_mode: 'interactive', environment: 'dev', touches_secrets: false, paid_api: false, external_send: false, production_change: false, irreversible: false });
const tighter = (a, b) => (RANK[b] > RANK[a] ? b : a);

/** 台帳を読んで検査する。不正なら throw（黙って緩い台帳で動かない） */
export function loadCatalog(file = DEFAULT_CATALOG) {
  const c = JSON.parse(readFileSync(file, 'utf8'));
  const bad = (m) => { throw new Error(`intents catalog invalid: ${m}`); };
  if (!Array.isArray(c.forbidden_prefixes) || c.forbidden_prefixes.some((p) => typeof p !== 'string' || !/^[a-z][a-z0-9.-]*$/.test(p))) bad('forbidden_prefixes');
  if (!c.intents || typeof c.intents !== 'object') bad('intents');
  for (const [name, i] of Object.entries(c.intents)) {
    if (!INTENT_RE.test(name)) bad(`name ${name}`);
    if (!CLASSES.includes(i.class)) bad(`${name}.class`);
    if (i.handler !== null && typeof i.handler !== 'string') bad(`${name}.handler`);
    if ((i.class === 'auto' || i.class === 'ai_check') && !i.handler) bad(`${name}: ${i.class} needs a handler`);
    if (i.class === 'forbidden' && i.handler) bad(`${name}: forbidden has no handler`);
    const f = i.flags ?? {};
    if (!WORK_CENTERS.includes(f.work_center) || !MODES.includes(f.execution_mode) || !ENVS.includes(f.environment) || FLAG_BOOLS.some((k) => typeof f[k] !== 'boolean')) bad(`${name}.flags`);
    if ((i.class === 'auto' || i.class === 'ai_check') && FLAG_BOOLS.some((k) => f[k])) bad(`${name}: ${i.class} must have all risk flags false`);
    if (i.max_params_bytes !== undefined && !(Number.isInteger(i.max_params_bytes) && i.max_params_bytes <= 14_000)) bad(`${name}.max_params_bytes`);
    // usage（2026-11-16）：params の形の誤りで断った時に依頼元へ返す、呼び方の 1 行（台帳に書いた決まった文だけ＝依頼の中身は混ざらない）
    if (i.usage !== undefined && !isHint(i.usage)) bad(`${name}.usage`);
    // 確認カード（2026-12-18・approval-card.mjs）：card は何を・どこで・何が変わるかの決まった文。card_approval: false はカードでの承認から外す（Mac の端末の承認だけ）
    if (i.card !== undefined && !(i.card && typeof i.card === 'object' && ['what', 'where', 'changes'].every((k) => typeof i.card[k] === 'string' && i.card[k].length >= 1 && i.card[k].length <= 300) && Object.keys(i.card).length === 3)) bad(`${name}.card`);
    if (i.card_approval !== undefined && typeof i.card_approval !== 'boolean') bad(`${name}.card_approval`);
    // 期限と作り手（2026-12-23・docs/repair.md §9）。hub_only は Task Hub の中（submitInternal）だけが作れる
    const within = (v, lo, hi) => v === undefined || (Number.isInteger(v) && v >= lo && v <= hi);
    if (!within(i.approval_ttl_minutes, 5, 1440)) bad(`${name}.approval_ttl_minutes`);
    if (!within(i.awaiting_ttl_minutes, 5, 10_080)) bad(`${name}.awaiting_ttl_minutes`);
    if (!within(i.max_attempts, 1, 3)) bad(`${name}.max_attempts`);
    if (i.hub_only !== undefined && typeof i.hub_only !== 'boolean') bad(`${name}.hub_only`);
    // route（2026-12-21）：'work' だけ（誰が動くかを executor-route に聞く work.request）。auto には付けない（ai_check か human_required）
    if (i.route !== undefined && !(i.route === 'work' && i.class !== 'auto')) bad(`${name}.route`);
  }
  return c;
}

/** 削除の語（intent の区切り〔.・-・_〕のどれかの部品が当たれば forbidden）。2026-12-07 Human 方針 */
export const DELETE_INTENT_RE = /(^|[._-])(delete|remove|rm|trash|purge|wipe|erase|destroy|unlink|truncate|drop)([._-]|$)/;

/** 承認・却下の名前の intent（task.approve・task.reject と、その下）は台帳に関係なく forbidden。承認は承認の封（card-approval.mjs）と Mac の端末の承認だけ（2026-12-18） */
export const APPROVAL_INTENTS = /^task\.(approve|reject)(\.|$)/;

/** local config を読んで検査する。file は他のユーザーが書ける権限だと拒否 */
export function loadLocalConfig(file) {
  const st = statSync(file);
  if (st.mode & 0o022) throw new Error('config is writable by group/others');
  return validateConfig(JSON.parse(readFileSync(file, 'utf8')));
}
export function validateConfig(c) {
  const bad = (m) => { throw new Error(`config invalid: ${m}`); };
  if (!c || typeof c !== 'object' || !c.sources || typeof c.sources !== 'object') bad('sources');
  if (!Array.isArray(c.businesses) || c.businesses.some((b) => typeof b !== 'string' || !ID_RE.test(b))) bad('businesses');
  for (const [id, s] of Object.entries(c.sources)) {
    if (!ID_RE.test(id)) bad(`source ${id}`);
    if (!Array.isArray(s.channels) || !s.channels.length || s.channels.some((x) => !ID_RE.test(x))) bad(`${id}.channels`);
    if (!Array.isArray(s.businesses) || !s.businesses.length || s.businesses.some((b) => !c.businesses.includes(b))) bad(`${id}.businesses`);
    if (s.intents !== undefined && (!Array.isArray(s.intents) || s.intents.some((x) => !INTENT_RE.test(x)))) bad(`${id}.intents`);
    if (s.business_intents !== undefined) {
      const bi = s.business_intents;
      if (!bi || typeof bi !== 'object' || Array.isArray(bi)) bad(`${id}.business_intents`);
      for (const [b, list] of Object.entries(bi)) {
        if (!s.businesses.includes(b)) bad(`${id}.business_intents.${b}`); // 依頼元の businesses の外の business は書けない（広げる道にしない）
        if (!Array.isArray(list) || list.some((x) => typeof x !== 'string' || !INTENT_RE.test(x))) bad(`${id}.business_intents.${b}`);
        if (s.intents && list.some((x) => !s.intents.includes(x))) bad(`${id}.business_intents.${b}`); // intents の外は書けない（絞るだけ）
      }
    }
  }
  for (const k of ['hermes_inbox', 'hermes_outbox', 'brief_path']) if (c[k] !== undefined && (typeof c[k] !== 'string' || !c[k].startsWith('/'))) bad(k);
  if (c.utc_offset_minutes !== undefined && !(Number.isInteger(c.utc_offset_minutes) && c.utc_offset_minutes >= -720 && c.utc_offset_minutes <= 840)) bad('utc_offset_minutes');
  // Dropbox の業務の範囲（2026-11-13・Human が承認したフォルダだけ）。business は上の businesses のどれか
  if (c.dropbox !== undefined) {
    let scopes;
    try { scopes = loadScopes(c.dropbox); } catch { bad('dropbox'); }
    for (const b of scopes.keys()) if (!c.businesses.includes(b)) bad(`dropbox.${b}`);
  }
  // Vault を読む範囲（2026-12-07・Human の発注・docs/vault-read.md）。area × business と下限の除外（下限は config で外せない）
  if (c.vault !== undefined) { try { validateVaultConfig(c.vault, c.businesses); } catch { bad('vault'); } }
  // Mac mini の許可した folder・AI 作業領域（2026-12-07・docs/local-files.md）。area × business と下限の除外（config で外せない）
  if (c.files !== undefined) { try { validateFilesConfig(c.files, c.businesses); } catch { bad('files'); } }
  // Mac mini 本体の計測を status.query の詳細に入れるか（2026-12-07）
  if (c.host_metrics !== undefined && !(c.host_metrics && typeof c.host_metrics === 'object' && typeof c.host_metrics.enabled === 'boolean' && Object.keys(c.host_metrics).length === 1)) bad('host_metrics');
  // Hermes の無人の実行（2026-12-18・docs/hermes-work.md §13）：{ enabled: boolean } だけ。無い＝無効（承認済みでも端末の Human が実行する）
  if (c.hermes_unattended !== undefined && !(c.hermes_unattended && typeof c.hermes_unattended === 'object' && !Array.isArray(c.hermes_unattended) && typeof c.hermes_unattended.enabled === 'boolean' && Object.keys(c.hermes_unattended).length === 1)) bad('hermes_unattended');
  // Duet の確認カードでの承認（2026-12-18・docs/duet-approval-card.md）。無い・enabled が false ＝カードの承認は全部断る。sources は承認を受けてよい依頼元
  if (c.card_approval !== undefined) {
    const ca = c.card_approval;
    if (!ca || typeof ca !== 'object' || Array.isArray(ca) || typeof ca.enabled !== 'boolean' || !Array.isArray(ca.sources) || ca.sources.some((x) => typeof x !== 'string' || !Object.hasOwn(c.sources, x) || x === 'human-cli') || Object.keys(ca).some((k) => k !== 'enabled' && k !== 'sources')) bad('card_approval');
  }
  // Dropbox の受付（2026-12-21・docs/t7-inbox.md）：{ state: "<絶対 path>" }＝状況を status.query・写しに出す。T7 のメモ：{ enabled: boolean }
  if (c.inbox !== undefined && !(c.inbox && typeof c.inbox === 'object' && !Array.isArray(c.inbox) && typeof c.inbox.state === 'string' && c.inbox.state.startsWith('/') && Object.keys(c.inbox).length === 1)) bad('inbox');
  if (c.t7_memo !== undefined && !(c.t7_memo && typeof c.t7_memo === 'object' && !Array.isArray(c.t7_memo) && typeof c.t7_memo.enabled === 'boolean' && Object.keys(c.t7_memo).length === 1)) bad('t7_memo');
  // 控え 2 つの状況を出す元（2026-12-23・docs/offsite-backup.md）：{ state: "<mac-runtime-state の絶対 path>" }
  if (c.backups !== undefined && !(c.backups && typeof c.backups === 'object' && !Array.isArray(c.backups) && typeof c.backups.state === 'string' && c.backups.state.startsWith('/') && Object.keys(c.backups).length === 1)) bad('backups');
  // モデルの終了の見張り（2026-12-23・docs/model-watch.md）：{ state: "<mac-runtime-state の絶対 path>", card?: { source, business } }。card がある時だけ、切り替えの準備の承認カードを作る
  if (c.models !== undefined) {
    const m = c.models;
    if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.state !== 'string' || !m.state.startsWith('/') || Object.keys(m).some((k) => k !== 'state' && k !== 'card')) bad('models');
    if (m.card !== undefined && !(m.card && typeof m.card === 'object' && !Array.isArray(m.card) && Object.keys(m.card).sort().join() === 'business,source' && Object.hasOwn(c.sources, m.card.source) && c.sources[m.card.source].businesses?.includes(m.card.business))) bad('models.card');
  }
  // 決まった直し（2026-12-23・docs/repair.md）：電話 AI のひな形を読む kit の clone の場所
  if (c.fix !== undefined && !(c.fix && typeof c.fix === 'object' && !Array.isArray(c.fix) && typeof c.fix.kit_dir === 'string' && c.fix.kit_dir.startsWith('/') && Object.keys(c.fix).length === 1)) bad('fix');
  if (c.business_backup_dir !== undefined && (typeof c.business_backup_dir !== 'string' || !c.business_backup_dir.startsWith('/'))) bad('business_backup_dir');
  return c;
}

/** 既定の Gateway：in-process・rules だけで答える executor-route・env 空（engine にも Gateway にも渡す＝process.env の EDL_ENVIRONMENT・EDL_GATEWAY_* が分類を変えない）・メモリの meter（repo の data/ に書かない） */
export function defaultGateway() {
  return createGateway({ env: {}, engine: createDecisionLayerEngine({ mode: 'production', env: {}, meter: createMemoryMeter() }) });
}

/** Gateway の答えを task に残す要約へ。文・本文は残さない */
function summarize(envelope, interp) {
  const d = envelope?.decision;
  return { status: envelope?.ok === true ? 'ok' : 'error', next: interp.next, reason: interp.reason, tier: d?.tier ?? null, executor: d?.outcome?.recommended_executor ?? null, rule: typeof d?.rationale === 'string' ? d.rationale.slice(0, 80) : null };
}

async function askGateway(gateway, intent, flags, extra = null) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), GATEWAY_TIMEOUT_MS);
  timer.unref?.();
  try {
    const request = {
      contract_version: '1', decision_type: 'executor-route', application_id: GATEWAY_APPLICATION_ID, project_id: GATEWAY_PROJECT_ID,
      // input は構造情報だけ。依頼の summary・params は入れない（intent の名前が作業の説明）
      // extra（2026-12-21・work.request）：Task Hub が計算した振り分けの事実（request_kind・hermes_ready・paid_budget）と、その依頼の paid_api。言葉は入れない
      input: { work_center: flags.work_center, execution_mode: flags.execution_mode, environment: flags.environment, ...Object.fromEntries(FLAG_BOOLS.map((k) => [k, flags[k]])), ...(extra ?? {}), summary: intent },
    };
    const envelope = await Promise.race([
      gateway.decide(request, { via: 'sdk', signal: ac.signal }),
      new Promise((_, reject) => ac.signal.addEventListener('abort', () => reject(new Error('gateway_timeout')))),
    ]);
    return summarize(envelope, interpretEnvelope(envelope));
  } catch {
    return { status: 'error', next: 'human', reason: 'gateway_unavailable', tier: null, executor: null, rule: null };
  } finally { clearTimeout(timer); }
}

/**
 * work.request の振り分けの事実（2026-12-21）。store が無い呼び出し（exposure 等）は使用額を数えられない＝安全側（over）
 */
export function defaultWorkFacts({ config, store, now }) {
  const ready = hermesReady(config);
  const budget = store ? budgetFacts(store, now) : { spent_jpy: null, tripped: false, state: 'over' };
  return { ready, budget };
}

export function createPolicy({ catalog = loadCatalog(), config, gateway = defaultGateway(), workFacts = defaultWorkFacts }) {
  // 削除は禁止（2026-12-07 Human 方針「削除は禁止・AI 作業領域にも適用」）：名前のどの区切りにも削除の語がある intent は台帳・config に関係なく forbidden（承認もできない）
  const prefixMatch = (intent) => DELETE_INTENT_RE.test(intent) || APPROVAL_INTENTS.test(intent) || catalog.forbidden_prefixes.some((p) => (p.endsWith('.') ? intent.startsWith(p) : intent === p || intent.startsWith(`${p}.`)));
  const entryOf = (intent) => catalog.intents[intent] ?? null;

  /** 台帳と local config だけで決まる部分（Gateway なし）。{ ok:false, code } か { ok:true, class, handler, reasons, entry } */
  function base({ source, channel, envelope }) {
    const s = config.sources[source];
    if (!Object.hasOwn(config.sources, source) || !s) return { ok: false, code: 'unknown_source' };
    if (!s.channels.includes(channel)) return { ok: false, code: 'channel_not_allowed' };
    if (!config.businesses.includes(envelope.business) || !s.businesses.includes(envelope.business)) return { ok: false, code: 'business_not_allowed' };
    const entry = entryOf(envelope.intent);
    const reasons = [];
    if (prefixMatch(envelope.intent) || entry?.class === 'forbidden') return { ok: true, class: 'forbidden', handler: null, reasons: ['forbidden_intent'], entry };
    let cls = entry?.class ?? 'human_required';
    if (!entry) reasons.push('unknown_intent');
    if (s.intents && !s.intents.includes(envelope.intent)) { cls = tighter(cls, 'human_required'); reasons.push('intent_not_in_source_allowlist'); }
    const perBusiness = s.business_intents && Object.hasOwn(s.business_intents, envelope.business) ? s.business_intents[envelope.business] : null;
    if (perBusiness && !perBusiness.includes(envelope.intent)) { cls = tighter(cls, 'human_required'); reasons.push('intent_not_in_business_allowlist'); }
    return { ok: true, class: cls, handler: entry?.handler ?? null, reasons, entry };
  }

  return {
    catalog,
    config,
    entry: entryOf,
    /** 届く範囲（2026-11-24・scripts/task-hub-exposure.mjs）：その依頼元がその business でその intent を出した時の、台帳と config だけで決まる class（Gateway の前・厳しくなることはあっても緩くはならない） */
    reach({ source, business, intent }) {
      const s = config.sources[source];
      if (!s || !Object.hasOwn(config.sources, source)) return { ok: false, code: 'unknown_source' };
      const b = base({ source, channel: s.channels[0], envelope: { business, intent } });
      return b.ok ? { ok: true, class: b.class, reasons: b.reasons } : b;
    },
    /** 無人で走らせる時にもう一度（Gateway なしで）確かめる：config／台帳が変わっていたら止める */
    recheck(task) {
      const b = base({ source: task.source, channel: task.channel, envelope: { business: task.business, intent: task.intent } });
      if (!b.ok) return { ok: false, code: 'policy_changed' };
      if (b.class === 'forbidden') return { ok: false, code: 'forbidden_intent' };
      if ((b.handler ?? null) !== (task.handler ?? null)) return { ok: false, code: 'policy_changed' };
      if (RANK[b.class] > RANK[task.class]) return { ok: false, code: 'policy_changed' };
      return { ok: true };
    },
    /** 依頼を分類する。reject は task を作らない。params が台帳の形に合わない時は ok:true・invalid（intake が rejected の task にする） */
    async classify({ source, channel, envelope, store = null, now = Date.now() }) {
      const b = base({ source, channel, envelope });
      if (!b.ok) return b;
      if (b.class === 'forbidden') return { ok: true, class: 'forbidden', handler: null, reasons: b.reasons, catalog_class: b.entry?.class ?? 'forbidden', gateway: { status: 'skipped', reason: 'forbidden' }, entry: b.entry };
      const reasons = [...b.reasons];
      const max = b.entry?.max_params_bytes ?? DEFAULT_MAX_PARAMS_BYTES;
      let invalid = null;
      if (Buffer.byteLength(JSON.stringify(envelope.params), 'utf8') > max) invalid = 'params_too_large';
      else if (b.entry?.params_schema && checkSpec(b.entry.params_schema, envelope.params)) invalid = 'params_invalid';
      const catalogClass = b.entry?.class ?? 'human_required';
      if (invalid) return { ok: true, class: b.class, handler: b.handler, reasons: [...reasons, invalid], catalog_class: catalogClass, gateway: { status: 'skipped', reason: invalid }, invalid, entry: b.entry };
      let flags = b.entry?.flags ?? DEFAULT_FLAGS;
      // work.request（台帳の route: "work"・2026-12-21）：Duet の選んだ種類と Task Hub の事実を添えて、誰が動くかを executor-route（Jev）に決めさせる。
      // 台帳の flags は全部 false（受け付け自体は何も変えない）。有料になりうる analyze だけ、この依頼の paid_api を true にして聞く（上限の外なら human＝カード）
      let route = null;
      if (b.entry?.route === 'work' && REQUEST_KINDS.includes(envelope.params?.kind)) {
        let facts;
        try { facts = workFacts({ config, store, now }); } catch { facts = { ready: false, budget: { spent_jpy: null, tripped: false, state: 'over' } }; }
        const extra = routeInput({ kind: envelope.params.kind, ready: facts.ready, budget: facts.budget?.state });
        flags = { ...flags, paid_api: extra.paid_api };
        const { paid_api: _p, ...rest } = extra;
        route = { kind: envelope.params.kind, hermes_ready: extra.hermes_ready, ...(extra.paid_budget ? { budget: { state: extra.paid_budget, spent_jpy: facts.budget?.spent_jpy ?? null } } : {}), input: rest };
      }
      const g = await askGateway(gateway, envelope.intent, flags, route ? route.input : null);
      if (route) { route.executor = g.executor ?? null; route.rule = g.rule ?? null; delete route.input; }
      let cls = b.class;
      if (g.next === 'review') {
        // auto は全部の flag が false の時だけ残れる。ai_check は review なら Human
        if (!(cls === 'auto' && FLAG_BOOLS.every((k) => !flags[k]))) cls = tighter(cls, 'human_required');
      } else if (g.next !== 'candidate') cls = tighter(cls, 'human_required'); // human／stop／失敗は少なくとも Human
      if (cls !== b.class) reasons.push(`gateway_${g.next}`);
      return { ok: true, class: cls, handler: b.handler, reasons, catalog_class: catalogClass, gateway: g, entry: b.entry, ...(route ? { route } : {}) };
    },
  };
}
