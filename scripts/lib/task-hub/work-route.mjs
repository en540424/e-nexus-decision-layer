/**
 * work.request の振り分け（2026-12-21・Human 決定）：
 *   「Duet には普通の言葉で頼む。Duet が intent と中身を決める。Hermes を使うか、Mac mini でそのまま返すかは Jev（Gateway）が決める。
 *    Hermes の有料の実行は上限（Haiku だけ・月 1,000 円）の中なら承認なし。超えそうな時と取り返しのつかない作業の時だけ確認カード」
 *
 * 分担：Duet は依頼の言葉と種類（kind：status・find・analyze・code）だけを決める。誰が動くか（Task Hub がその場で・Hermes・Claude Code・Human の確認カード）は
 * Task Hub が計算した事実（hermes_ready・paid_budget）を添えて Decision Layer の executor-route（policies/routing/rules/executor-route.json の work-*）が決める。
 * Decision Layer は承認しない：上限の中の Hermes は Human が決めた上限（hermes-budget.mjs）の範囲の実行で、上限の外は Human の確認カード。
 */
import { lstatSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { budgetState, jstMonth, monthSpendJpy } from './hermes-budget.mjs';

export const REQUEST_KINDS = Object.freeze(['status', 'find', 'analyze', 'code']);
/** root 所有の専用スクリプト（scripts/lib/hermes-op-build.mjs の HERMES_OP_PATH と同じ・tests が一致を見る） */
export const HERMES_OP_PATH = '/usr/local/libexec/e-nexus-hermes/hermes-op';
/** hermes-op が置く「止めた」印は hermes の台帳＝enexus から読めない。Task Hub の側の印（hermes-auto が op の spend で知った時に置く） */
export const TRIPPED_MARK = 'hermes-budget-tripped';

/** 専用スクリプトが入っているか（root 所有・group／other が書けない・親の folder も root）。中身は読まない */
export function opInstalledLite(file = HERMES_OP_PATH, { lstat = lstatSync } = {}) {
  try {
    const st = lstat(file);
    if (!st.isFile() || st.uid !== 0 || (st.mode & 0o022)) return false;
    for (let d = path.dirname(file); d !== '/'; d = path.dirname(d)) {
      const ds = lstat(d);
      if (!ds.isDirectory() || ds.uid !== 0 || (ds.mode & 0o022)) return false;
    }
    return true;
  } catch { return false; }
}

/** Hermes を無人で動かせるか（config の hermes_unattended・inbox／outbox・専用スクリプト）。事実であって許可ではない */
export function hermesReady(config, { opInstalled = opInstalledLite } = {}) {
  if (config?.hermes_unattended?.enabled !== true) return false;
  if (typeof config.hermes_inbox !== 'string' || typeof config.hermes_outbox !== 'string') return false;
  try { if (!statSync(config.hermes_inbox).isDirectory() || !statSync(config.hermes_outbox).isDirectory()) return false; } catch { return false; }
  return opInstalled() === true;
}

/** hermes-op が止めた（budget_tripped・hard_cap）ことを Task Hub の側にも残す（Jev の paid_budget が over になる＝次の依頼は確認カード）。中身は code と時刻だけ */
export function markTripped(store, code, nowMs) {
  if (!['budget_tripped', 'hard_cap'].includes(code)) return false;
  try { writeFileSync(store.path(TRIPPED_MARK), `${JSON.stringify({ code, at: new Date(nowMs).toISOString(), month: jstMonth(nowMs) })}\n`, { mode: 0o600 }); return true; } catch { return false; }
}

/** 今月の使用額と上限の判定（store の hermes-jobs の usage から・安全側）。tripped は Task Hub の側の印 */
export function budgetFacts(store, nowMs) {
  let jobs = [];
  try { jobs = store?.listHermesJobs?.() ?? []; } catch { jobs = []; }
  const spent = monthSpendJpy(jobs, nowMs);
  let tripped = false;
  try {
    const m = JSON.parse(readFileSync(store.path(TRIPPED_MARK), 'utf8'));
    // 止めた印：budget_tripped（1 件の上限・model の違い）は Human が消すまで。hard_cap（止める上限に届いた）はその月の間だけ
    tripped = m?.code === 'budget_tripped' || (m?.code === 'hard_cap' && m?.month === jstMonth(nowMs));
  } catch { tripped = false; }
  return { spent_jpy: spent, tripped, state: budgetState({ spentJpy: spent, tripped }) };
}

/**
 * executor-route に添える input（構造の事実だけ。依頼の言葉は入れない）。
 * analyze で Hermes が使える時だけ paid_api＝true と paid_budget を添える（work-analyze-hermes／over-budget が読む）。他は paid_api＝false
 */
export function routeInput({ kind, ready, budget }) {
  const analyzeHermes = kind === 'analyze' && ready === true;
  return {
    request_kind: kind,
    hermes_ready: ready === true,
    paid_api: analyzeHermes,
    ...(analyzeHermes ? { paid_budget: budget === 'within' ? 'within' : 'over' } : {}),
  };
}

/** Hermes の仕事の 1 件か（hermes.task か、Jev が Hermes に振って渡した work.request）。渡し終えた（succeeded）物だけ */
export function isHermesJobTask(t) {
  if (!t || t.state !== 'succeeded') return false;
  if (t.intent === 'hermes.task') return true;
  return t.intent === 'work.request' && t.result?.route === 'hermes' && t.result?.delivered === true;
}
/** Hermes に渡しうる intent か（状態に関係なく。一覧・記録の取り込みの入口で使う） */
export const isHermesIntent = (t) => t?.intent === 'hermes.task' || t?.intent === 'work.request';

/**
 * Hermes へ渡す仕事の中身（inbox の file の title・body・kind）。hermes.task は params のまま。work.request は依頼の言葉を body に、
 * 決まった title と kind 'work'（Task Hub の状況を context に添える・lib/task-hub/hermes-work.mjs の KIND_GUIDES.work）
 */
export function hermesWorkOf(task) {
  if (task?.intent === 'work.request') {
    const req = String(task.params?.request ?? '');
    const head = req.replace(/\s+/g, ' ').trim().slice(0, 80);
    return { title: `Duet の依頼：${head}`.slice(0, 120), body: req, kind: 'work' };
  }
  return { title: task?.params?.title, body: task?.params?.body, kind: task?.params?.kind };
}
