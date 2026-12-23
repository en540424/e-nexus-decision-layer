/**
 * work.request の handler（2026-12-21・Human 決定「Duet には普通の言葉で頼む・Hermes を使うかは Jev が決める」・work-route.mjs）。
 * 誰が動くかは受け付けの時に executor-route（Jev）が決めて task.decision.route に残っている。ここはその答えのとおりに動かすだけ：
 *
 *   status  → task-hub：status.query（その業務で許されていれば）と task.status の最近の一覧をその場で返す（読むだけ）
 *   find    → task-hub：その業務で許された検索（file.search・dropbox.search・gdrive.search・vault.search）を同時に回してまとめて返す（読むだけ）
 *   analyze → hermes：Hermes の inbox へ 1 件渡す（上限の中＝Jev が hermes、上限の外＝カードで Human が押した後）。結果は Hermes の後で同じ task_ref に返る
 *             → task-hub：Hermes を無人で動かせない・その業務で許されていない時は status と同じデータを返す（まとめは Duet）
 *   code    → claude-code：Mac mini の Claude Code の新しいセッション（claude.session.start と同じ handler・permission default）
 *
 * 許す範囲は依頼元の config（intents・business_intents）のまま：その業務で許されていない intent の代わりには動かない（広げる道にしない）。
 * 承認はしない：上限の外・Human-only は受け付けの時に human_required になっていて、Human の承認（カード）の後でだけここへ来る。
 */
import { approvalProblem } from './approval.mjs';
import { fail } from './handler-error.mjs';
import { hermesReady } from './work-route.mjs';
import { inboxView } from '../inbox/dropbox-inbox.mjs';
import { backupsView } from '../t7/backup-view.mjs';
import { modelsView } from '../model-watch/view.mjs';

export const FIND_INTENTS = Object.freeze(['file.search', 'dropbox.search', 'gdrive.search', 'vault.search']);
const FIND_TIMEOUT_MS = 40_000;
/** kind code で始める Claude Code の session の 1 日の上限（依頼元ごと） */
export const CODE_STARTS_PER_DAY = 10;
const FIND_ITEMS = 8;
/** 結果の板の 1 件は 16 KiB まで（store の MAX_BODY_BYTES）。まとめの結果はこれより小さく保つ */
export const WORK_RESULT_MAX_BYTES = 12 * 1024;
const size = (o) => Buffer.byteLength(JSON.stringify(o), 'utf8');

/** その依頼元のその業務で許された intent か（config の intents と business_intents。policy.mjs の base と同じ読み） */
export function allowedIntent(config, task, intent) {
  const s = config?.sources?.[task.source];
  if (!s || !Object.hasOwn(config.sources, task.source)) return false;
  if (s.intents && !s.intents.includes(intent)) return false;
  const per = s.business_intents && Object.hasOwn(s.business_intents, task.business) ? s.business_intents[task.business] : null;
  if (per && !per.includes(intent)) return false;
  return true;
}

/** 配列の field を短くする（一覧の頭 n 件だけ。数は残す） */
function trimLists(result, n) {
  if (!result || typeof result !== 'object') return result;
  const out = Array.isArray(result) ? result.slice(0, n) : { ...result };
  if (!Array.isArray(result)) {
    for (const [k, v] of Object.entries(out)) {
      if (Array.isArray(v) && v.length > n) { out[k] = v.slice(0, n); out[`${k}_total`] = v.length; }
    }
  }
  return out;
}

function fitResult(result, shrink) {
  let r = result;
  for (const n of [FIND_ITEMS, 4, 2, 1]) { r = shrink(n); if (size(r) <= WORK_RESULT_MAX_BYTES) return r; }
  return { ...shrink(0), truncated: true };
}

async function runSub(handlers, ctx, intent, params, { store, now }) {
  const h = handlers[intent];
  if (!h) return { intent, code: 'no_handler' };
  try {
    if (h.group) { const until = store.groupBreaker?.(h.group)?.until; if (until && Date.parse(until) > now) return { intent, code: 'suspended' }; }
    const sub = { ...ctx, task: { ...ctx.task, intent, params } };
    const out = await Promise.race([
      Promise.resolve().then(() => h.run(sub)),
      new Promise((_, reject) => { const t = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'timeout' })), FIND_TIMEOUT_MS); t.unref?.(); }),
    ]);
    return { intent, result: out?.result ?? null };
  } catch (e) {
    const code = typeof e?.code === 'string' && /^[a-z0-9_]{1,48}$/.test(e.code) ? e.code : 'failed';
    return { intent, code };
  }
}

async function statusData(handlers, ctx, { store, now }) {
  const { task, config } = ctx;
  const parts = [];
  if (allowedIntent(config, task, 'status.query')) parts.push(runSub(handlers, ctx, 'status.query', { detail: true }, { store, now }));
  if (allowedIntent(config, task, 'task.status')) parts.push(runSub(handlers, ctx, 'task.status', { view: 'recent', limit: 10 }, { store, now }));
  if (allowedIntent(config, task, 'task.status') && allowedIntent(config, task, 'note.record')) parts.push(runSub(handlers, ctx, 'task.status', { view: 'writers' }, { store, now }).then((g) => ({ ...g, intent: 'writers' }))); // Vault の書き込みの担当（2026-12-23）
  const got = await Promise.all(parts);
  const out = Object.fromEntries(got.map((g) => [g.intent, g.result ?? { code: g.code }]));
  // Dropbox の Mac mini受付の状況（2026-12-21）：status.query が許されていない業務（e-step）にも、その業務の受付の分は出す
  if (!out['status.query']?.inbox) { const v = inboxView(config, task.business, now); if (v) out.inbox = v; }
  if (!out['status.query']?.backups) { const v = backupsView(config, now); if (v) out.backups = v; } // 控えの結果（2026-12-23）
  if (!out['status.query']?.models) { const v = modelsView(config, now); if (v) out.models = v; } // モデルの終了予定（2026-12-23）
  return out;
}

/**
 * handlers：HANDLERS の表を返す関数（handlers.mjs から渡す＝循環 import をしない）。deliverToHermes：hermes.task の handler と同じ inbox への書き（authorization つき）
 */
export function makeWorkRequestHandler({ handlers, deliverToHermes, ready = hermesReady }) {
  return {
    resumable: false, // Hermes へ渡す・Claude Code を始める＝途中で止まったら二度しない
    async run(ctx) {
      const { task, store, config, now } = ctx;
      const H = handlers();
      const kind = task.params?.kind;
      const route = task.decision?.route ?? null;
      if (!route || route.kind !== kind) throw fail('route_missing'); // 受け付けで必ず決めている（無い＝古い・壊れた記録）
      const base = { route_decided_by: 'jev', executor: route.executor, kind };

      if (kind === 'status') {
        const data = await statusData(H, ctx, { store, now });
        return { result: fitResult(data, (n) => ({ ...base, route: 'task-hub', ...Object.fromEntries(Object.entries(data).map(([k, v]) => [k, trimLists(v, Math.max(n, 1))])) })) };
      }

      if (kind === 'find') {
        const query = typeof task.params.query === 'string' ? task.params.query : null;
        if (!query) throw fail('params_query_required', { expected: true }); // params_ で始まる code は台帳の usage が hint として返る（runner）
        const intents = FIND_INTENTS.filter((i) => allowedIntent(config, task, i) && H[i]);
        if (!intents.length) throw fail('find_not_allowed_for_business', { expected: true });
        const got = await Promise.all(intents.map((i) => runSub(H, ctx, i, { query }, { store, now })));
        const make = (n) => ({ ...base, route: 'task-hub', query, results: Object.fromEntries(got.map((g) => [g.intent, g.result ? trimLists(g.result, Math.max(n, 1)) : { code: g.code }])) });
        return { result: fitResult(null, make) };
      }

      if (kind === 'analyze') {
        // Hermes へ渡すのは：Jev が hermes を選んだ（上限の中）か、上限の外で Human がカードで承認した時だけ。しかも今も Hermes を無人で動かせて、その業務で hermes.task が許されている時
        const approved = Boolean(task.approval) && approvalProblem(task, now) === null;
        const toHermes = (route.executor === 'hermes' || (route.executor === 'human' && approved && route.hermes_ready === true))
          && allowedIntent(config, task, 'hermes.task') && ready(config);
        if (toHermes) {
          const auth = approved ? { by: 'human', via: task.approval.via ?? 'terminal', at: task.approval.at, digest: task.approval.digest, expires_at: task.approval.expires_at }
            : { by: 'budget', at: new Date(now).toISOString(), digest: task.content_digest, expires_at: new Date(now + 24 * 3_600_000).toISOString() };
          const r = deliverToHermes({ ...ctx, authorization: auth });
          return { result: { ...base, route: 'hermes', delivered: true, hermes: { status: 'waiting' }, hermes_auth: auth, ...(route.budget ? { budget: route.budget } : {}), ...(r?.result?.already ? { already: true } : {}) } };
        }
        const data = await statusData(H, ctx, { store, now });
        const why = !allowedIntent(config, task, 'hermes.task') ? 'hermes_not_allowed_for_business' : !ready(config) ? 'hermes_not_ready' : 'jev_chose_task_hub';
        return { result: fitResult(data, (n) => ({ ...base, route: 'task-hub', note: `${why}: Hermes did not run. Summarize the data below yourself for the user.`, ...Object.fromEntries(Object.entries(data).map(([k, v]) => [k, trimLists(v, Math.max(n, 1))])) })) };
      }

      if (kind === 'code') {
        if (!allowedIntent(config, task, 'claude.session.start')) throw fail('code_not_allowed_for_business', { expected: true });
        // Jev が claude-code を選んだ時だけ（カードの承認では始めない：work.request のカードの文は Hermes の物・監査 2026-12-21 M7）
        if (route.executor !== 'claude-code') throw fail('route_mismatch', { expected: true });
        // 1 日の回数の上限（その依頼元・24 時間・監査 M6）。始めた session は Max の枠と Mac の process を使う＝止まらない起動を作らない
        const since = now - 24 * 3_600_000;
        const started = store.listTasks().filter((t) => t.source === task.source && t.intent === 'work.request' && t.result?.route === 'claude-code' && Date.parse(t.updated_at) >= since).length;
        if (started >= CODE_STARTS_PER_DAY) throw fail('code_daily_limit', { expected: true });
        const h = H['claude.session.start'];
        if (!h) throw fail('no_handler');
        const out = await h.run({ ...ctx, task: { ...task, intent: 'claude.session.start', params: { prompt: task.params.request } } });
        return { result: { ...base, route: 'claude-code', ...(out?.result ?? {}) } };
      }
      throw fail('params_kind_unknown', { expected: true });
    },
  };
}
