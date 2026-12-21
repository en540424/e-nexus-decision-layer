/**
 * Hermes の有料の実行の上限（2026-12-21・Human 決定「Haiku だけ・月 1,000 円まで。上限の中なら承認なしで自動。超えそうな時だけ確認カード」）。
 *
 * 2 つの線：
 *   1. 普段の上限（soft・Task Hub が守る）：月 MONTHLY_CAP_JPY 円。今月の使用額 + 1 件の上限（PER_TASK_CAP_JPY）が月の上限を超える時は、
 *      Jev（executor-route）が human を返す＝確認カード。えんさんが押せば、その 1 件だけは上限を超えて動く。
 *   2. 止める上限（hard・root 所有の専用スクリプト hermes-op が hermes の権限の台帳で守る）：月 HARD_CAP_JPY 円。enexus のどの process からも
 *      書き換えられない（台帳は hermes ユーザーの物）。カードで押しても越えない。上げるのは Human（専用スクリプトの入れ直し）。
 *   1 件ごと：実行の後に 1 件の額が PER_TASK_CAP_JPY を超えた・model が Haiku でなかった時は、hermes-op が「止めた」印（tripped）を置き、
 *   以後の自動の実行を全部止める（戻すのは Human）。
 *
 * 額は安全側に高く数える：Haiku 5.5 の単価（2026-11-03 時点の公式の表：入力 $0.10・出力 $0.50／100 万 token。100K token を超える入力の時は $0.50・$2.50）の
 * 高い方の段で、cache の書きは 1 時間の TTL の 2 倍、cache の読みは 0.1 倍。為替は 1 ドル 160 円。実際の請求は Anthropic の Console（Human）で見る。
 * 2026-11-18 の実機の 1 件（出力 1385・cache 読み 11223・cache 書き 8218 token）はこの数え方で 約 1.8 円。
 */

/** 100 万 token あたりの US ドル（高い方の段・安全側） */
export const PRICES_USD_PER_MTOK = Object.freeze({ input: 0.5, output: 2.5, cache_write: 1.0, cache_read: 0.05 });
export const USD_JPY = 160;
export const MONTHLY_CAP_JPY = 1000;
export const PER_TASK_CAP_JPY = 30;
export const HARD_CAP_JPY = 2000;
/** 1 日（24 時間）の実行の回数の上限（hermes-op が守る。暴走・空回りの止め） */
export const MAX_RUNS_PER_DAY = 60;
/** 使ってよい model（usage の model がこれに合わなければ止める） */
export const ALLOWED_MODEL_RE = /^claude-haiku-/;
export const ALLOWED_MODEL_SOURCE = '^claude-haiku-';
/** 月の区切りは日本時間 */
export const JST_OFFSET_MIN = 9 * 60;

const tok = (v) => (Number.isInteger(v) && v >= 0 && v < 1e9 ? v : 0);

/** usage（hermes-work.mjs の pickUsage の形）から円（小数 2 桁で切り上げ）。数が無ければ 0 */
export function costJpy(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const p = PRICES_USD_PER_MTOK;
  const usd = (tok(usage.input_tokens) * p.input + tok(usage.output_tokens) * p.output + tok(usage.cache_write_tokens) * p.cache_write + tok(usage.cache_read_tokens) * p.cache_read) / 1e6;
  return Math.ceil(usd * USD_JPY * 100) / 100;
}

/** 日本時間の年月（'2026-12'） */
export function jstMonth(ms) {
  const d = new Date(ms + JST_OFFSET_MIN * 60_000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Task Hub の記録（hermes-jobs の usage）から今月の使用額。jobs は store.listHermesJobs() の配列。
 * 1 件の usage は最後の試行の物しか残らない（やり直しの前の回の分は数えない）＝安全側にするため、試行が 2 回以上の job は 1 件の上限を足す。
 * 終わり方が done／failed でない・usage の無い試行は 1 件の上限で数える（hermes-op の台帳と同じ）。実行しなかった budget_hold・usage の無い dismissed は 0
 */
export function monthSpendJpy(jobs, nowMs) {
  const month = jstMonth(nowMs);
  let sum = 0;
  for (const j of Array.isArray(jobs) ? jobs : []) {
    const at = Date.parse(j?.ended_at ?? j?.updated_at ?? '');
    if (!Number.isFinite(at) || jstMonth(at) !== month) continue;
    // 時間切れ・結果なし・中断・実行中・usage の無い試行は、hermes-op と同じく 1 件の上限で数える（偽の usage・殺された実行で少なく見せない・監査 2026-12-21 M1／M3）
    const charged = ['done', 'failed'].includes(j.state) && j.usage ? costJpy(j.usage) : Math.max(costJpy(j.usage), PER_TASK_CAP_JPY);
    sum += (j.state === 'budget_hold' || (j.state === 'dismissed' && !j.usage)) ? 0 : charged;
    if (Number.isInteger(j.attempts) && j.attempts > 1) sum += (j.attempts - 1) * PER_TASK_CAP_JPY;
  }
  return Math.round(sum * 100) / 100;
}

/**
 * 普段の上限の判定（Jev の input の paid_budget）。'within'＝今月の額 + 1 件の上限 ≤ 月の上限、'over'＝超えそう。
 * 「止めた」印（hermes-op の tripped）が在る・hard の上限に届く時も 'over'（カードを出す。hard は押しても越えない＝実行の時に hermes-op が断る）
 */
export function budgetState({ spentJpy, tripped = false, cap = MONTHLY_CAP_JPY, perTask = PER_TASK_CAP_JPY }) {
  if (tripped) return 'over';
  if (!(Number.isFinite(spentJpy) && spentJpy >= 0)) return 'over';
  return spentJpy + perTask <= cap ? 'within' : 'over';
}
