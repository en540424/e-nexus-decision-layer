/**
 * 使っているモデルと、公式の終了予定・料金を突き合わせる（純粋な関数だけ）。料金の倍率は分からなければ null と言う（推し量らない）。
 */
export const SOON_DAYS = 30;
const DATE_SUFFIX = /-(\d{8}|\d{4}-\d{2}-\d{2})$/;

/** 日本の今日から、その日まで何日か */
export function daysLeft(date, now) {
  const today = new Date(now + 9 * 3600_000).toISOString().slice(0, 10);
  return Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}
export const levelOf = (days) => (days <= 0 ? 'ended' : days <= SOON_DAYS ? 'soon' : 'planned');

/**
 * 名前は完全一致（gpt-4o-transcribe と gpt-4o-mini-transcribe を混ぜない）。日付つきの版との対応は 2 つだけ：
 * 使っている名前が日付つきで、一覧に日付なしの名前がある／Anthropic の日付なしの名前は、一覧の日付つきの版を指す（公式ページの注記）。
 * OpenAI の日付なしの別名は新しい版を指すので、古い版の終了だけでは当てない
 */
export function matchRows(id, provider, rows) {
  const exact = rows.filter((r) => r.id === id);
  if (exact.length) return exact;
  if (DATE_SUFFIX.test(id)) return rows.filter((r) => r.id === id.replace(DATE_SUFFIX, ''));
  if (provider !== 'anthropic') return [];
  return rows.filter((r) => DATE_SUFFIX.test(r.id) && r.id.replace(DATE_SUFFIX, '') === id);
}

const times = (x) => `${Math.round(x * 10) / 10} 倍`;
export function priceCompare(next, current) {
  if (!next || !current || next.unit !== current.unit) return { price_ratio: null, price_note: '料金の比較はできません（公表の単位が違うか、不明）' };
  if (next.unit === 'minute') {
    if (!(current.minute > 0)) return { price_ratio: null, price_note: '料金の比較はできません' };
    const r = Math.round((next.minute / current.minute) * 100) / 100;
    return { price_ratio: r, price_note: `料金は今の約 ${times(r)}（1 分 ${next.minute} ドル・今は ${current.minute} ドル）` };
  }
  if (!(current.input > 0 && current.output > 0)) return { price_ratio: null, price_note: '料金の比較はできません' };
  const i = Math.round((next.input / current.input) * 100) / 100;
  const o = Math.round((next.output / current.output) * 100) / 100;
  return i === o ? { price_ratio: i, price_note: `料金は今の約 ${times(i)}` } : { price_ratio: null, price_note: `料金は今の入力 ${times(i)}・出力 ${times(o)}` };
}

const priceOf = (prices, id) => prices?.[id] ?? prices?.[id.replace(DATE_SUFFIX, '')] ?? null;

function candidatesFor(entry, row, inUse, prices, curated) {
  const current = priceOf(prices, entry.id) ?? curated?.current_price ?? null;
  const out = (curated?.candidates ?? []).map((c) => {
    const price = priceOf(prices, c.id) ?? c.price ?? null;
    const cmp = price ? priceCompare(price, current) : { price_ratio: null, price_note: c.price_note ?? '料金は不明' };
    return { id: c.id, label: c.label ?? c.id, reason: c.reason ?? '', ...cmp, api_change: c.api_change ?? '未確認' };
  });
  for (const id of row.replacements) {
    if (out.some((c) => c.id === id)) continue;
    // 同じ用途ですでに使っているモデルは、予備の後継にならない
    if (inUse.some((u) => u.id === id && u.used_by === entry.used_by && u.id !== entry.id)) continue;
    out.push({ id, label: id, reason: '公式の後継の案内', ...priceCompare(priceOf(prices, id), current), api_change: '未確認' });
  }
  return out.slice(0, 5);
}

/**
 * @param inUse 一覧の models
 * @param loaded loadSources の結果
 * @param successors successors.json の models
 */
export function evaluate(inUse, loaded, successors, now) {
  const findings = [];
  const unwatched = [];
  const problems = Object.entries(loaded).filter(([, v]) => v.problem).map(([source, v]) => ({ source, code: v.problem }));
  for (const entry of inUse) {
    const dep = loaded[`${entry.provider}_deprecations`];
    if (!dep) { unwatched.push({ model: entry.id, used_by: entry.used_by, why: 'no_official_list' }); continue; }
    // Anthropic と ElevenLabs のページは使えるモデルも載せる。載っていなければ名前違いかページの変化
    if (entry.provider !== 'openai' && !dep.problem && !matchRows(entry.id, entry.provider, (dep.listed ?? []).map((id) => ({ id }))).length) {
      problems.push({ source: `${entry.provider}_deprecations:${entry.id}`, code: 'model_not_listed' });
    }
    const rows = matchRows(entry.id, entry.provider, dep.models);
    const dated = rows.filter((r) => r.shutdown_date).sort((a, b) => a.shutdown_date.localeCompare(b.shutdown_date));
    if (!dated.length) continue; // 「非推奨・終了日は未定」は知らせない（決まった日が出たら知らせる）
    const row = dated[0];
    const days = daysLeft(row.shutdown_date, now);
    const prices = loaded[`${entry.provider}_pricing`]?.prices ?? {};
    findings.push({
      model: entry.id, provider: entry.provider, used_by: entry.used_by, role: entry.role,
      shutdown_date: row.shutdown_date, days_left: days, level: levelOf(days),
      replacement_official: row.replacements,
      candidates: candidatesFor(entry, row, inUse, prices, successors?.[entry.id]),
    });
  }
  findings.sort((a, b) => a.shutdown_date.localeCompare(b.shutdown_date));
  return { findings, unwatched, problems };
}
