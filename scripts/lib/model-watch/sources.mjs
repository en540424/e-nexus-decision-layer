/**
 * モデルの終了予定と料金の公式ページを読む（2026-12-23）。gpt-5-mini が終わって要約が 12 日間黙って失敗したことから。
 * ページの形は予告なく変わる：読めた行が少ない・日付が読めない・見出しが無い時は、必ず problem を返す（「終了予定なし」と区別する）。
 * 取りに行けるのは下の公式の host だけ（転送先も毎回確かめる）。送るのは一般的な User-Agent だけ。
 */

export const ALLOWED_HOSTS = Object.freeze(['developers.openai.com', 'platform.openai.com', 'platform.claude.com', 'docs.claude.com', 'elevenlabs.io']);
const TIMEOUT_MS = 20_000;
const MAX_BYTES = 3 * 1024 * 1024;

/** 2026-12-23 にこの Mac の素の fetch で 200・markdown が返ることを確かめた URL */
export const SOURCES = Object.freeze({
  openai_deprecations: { provider: 'openai', kind: 'deprecations', url: 'https://developers.openai.com/api/docs/deprecations.md' },
  openai_pricing: { provider: 'openai', kind: 'pricing', url: 'https://developers.openai.com/api/docs/pricing.md' },
  anthropic_deprecations: { provider: 'anthropic', kind: 'deprecations', url: 'https://platform.claude.com/docs/en/about-claude/model-deprecations.md' },
  anthropic_pricing: { provider: 'anthropic', kind: 'pricing', url: 'https://platform.claude.com/docs/en/about-claude/pricing.md' },
  elevenlabs_deprecations: { provider: 'elevenlabs', kind: 'deprecations', url: 'https://elevenlabs.io/docs/overview/models.md' },
});

const fail = (code) => Object.assign(new Error(code), { code });
const allowed = (u) => u.protocol === 'https:' && !u.port && !u.username && !u.password && ALLOWED_HOSTS.includes(u.hostname);

async function readCapped(res, max) {
  if (!res.body?.getReader) { const t = await res.text(); if (Buffer.byteLength(t) > max) throw fail('too_large'); return t; }
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel().catch(() => {}); throw fail('too_large'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function fetchText(url, { fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES } = {}) {
  let u = new URL(url);
  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; hop < 4; hop += 1) {
    if (!allowed(u)) throw fail('host_refused');
    const res = await fetchImpl(u.href, { redirect: 'manual', signal, headers: { 'user-agent': 'model-watch/1.0', accept: 'text/markdown, text/plain' } });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw fail('bad_redirect');
      u = new URL(loc, u);
      continue;
    }
    if (res.status !== 200) throw fail(`http_${res.status}`);
    return readCapped(res, maxBytes);
  }
  throw fail('too_many_redirects');
}

/* ---- markdown の表を読む部品 ---- */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const plain = (s) => String(s).replace(/<sup>.*?<\/sup>/g, '').replace(/<[^>]*>/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*/g, '').trim();
export function parseDate(s) {
  const m = /^([A-Za-z]{3})[a-z]*\.? (\d{1,2}), (\d{4})\b/.exec(plain(s)); // 後ろの「Earliest estimate」などの添え書きは許す
  const month = m ? MONTHS.indexOf(m[1].toLowerCase()) : -1;
  return month < 0 ? null : `${m[3]}-${String(month + 1).padStart(2, '0')}-${String(Number(m[2])).padStart(2, '0')}`;
}
const ids = (cell) => [...String(cell).matchAll(/`([A-Za-z0-9][A-Za-z0-9._-]*)`/g)].map((m) => m[1]);
const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

/** 表を全部取り出す。section は直前の ## 見出し */
export function tables(md) {
  const out = [];
  let section = '';
  let t = null;
  for (const line of String(md).split(/\r?\n/)) {
    if (line.trimStart().startsWith('|')) {
      if (!t) { t = { section, head: cells(line).map(plain), rows: [] }; out.push(t); }
      else if (!/^[\s|:-]+$/.test(line)) t.rows.push(cells(line));
      continue;
    }
    t = null;
    const h = /^## +(.+?)\s*$/.exec(line);
    if (h) section = plain(h[1]);
  }
  return out;
}
const col = (head, re) => head.findIndex((h) => re.test(h));

/* ---- 終了予定 ---- */

export function parseOpenAiDeprecations(md) {
  const models = [];
  let bad = 0;
  let upcoming = 0;
  for (const t of tables(md)) {
    const inUpcoming = /^Upcoming deprecations/i.test(t.section);
    const d = col(t.head, /^shutdown date$/i);
    const m = col(t.head, /^affected model/i);
    const r = col(t.head, /replacement/i);
    if (d < 0 || m < 0) { if (inUpcoming) bad += 1; continue; }
    for (const row of t.rows) {
      const date = parseDate(row[d] ?? '');
      const list = ids(row[m] ?? '');
      // 過去の表には「dashboard」のようにモデルの名前が無い行がある。これから終わる表では必ず名前がある
      if (!date || (inUpcoming && !list.length)) { bad += 1; continue; }
      if (inUpcoming) upcoming += list.length;
      for (const id of list) models.push({ id, shutdown_date: date, replacements: r < 0 ? [] : ids(row[r] ?? '') });
    }
  }
  const problem = !/^## Upcoming deprecations/m.test(md) || !/^## Past deprecations/m.test(md) || upcoming < 1 || models.length < 10 ? 'shape_changed' : bad ? 'unreadable_rows' : null;
  return { models, listed: models.map((x) => x.id), problem };
}

export function parseAnthropicDeprecations(md) {
  const models = [];
  const listed = [];
  const history = new Map();
  let bad = 0;
  let status = 0;
  const all = tables(md);
  for (const t of all) {
    const d = col(t.head, /^retirement date$/i);
    const m = col(t.head, /^deprecated model$/i);
    const r = col(t.head, /replacement/i);
    if (d < 0 || m < 0) continue;
    for (const row of t.rows) {
      const date = parseDate(row[d] ?? '');
      for (const id of ids(row[m] ?? '')) if (date && !history.has(id)) history.set(id, { shutdown_date: date, replacements: r < 0 ? [] : ids(row[r] ?? '') });
    }
  }
  for (const t of all) {
    const n = col(t.head, /^API model name$/i);
    const s = col(t.head, /^current state$/i);
    const d = col(t.head, /retirement date/i);
    if (n < 0 || s < 0 || d < 0) continue;
    for (const row of t.rows) {
      const id = plain(row[n] ?? '').replace(/`/g, '');
      const state = plain(row[s] ?? '');
      const raw = plain(row[d] ?? '');
      if (!/^claude-[a-z0-9-]+$/.test(id) || !/^(Active|Legacy|Deprecated|Retired)$/.test(state)) { bad += 1; continue; }
      status += 1;
      listed.push(id);
      // 「Not sooner than …」は終了の決定ではない
      if (state === 'Active' || state === 'Legacy') continue;
      const date = parseDate(raw);
      if (!date) { if (!/^(To be announced|N\/A)$/i.test(raw)) bad += 1; continue; }
      models.push({ id, shutdown_date: date, replacements: history.get(id)?.replacements ?? [] });
    }
  }
  for (const [id, h] of history) if (!models.some((x) => x.id === id)) models.push({ id, ...h });
  return { models, listed, problem: status < 5 ? 'shape_changed' : bad ? 'unreadable_rows' : null };
}

export function parseElevenLabsDeprecations(md) {
  const start = md.search(/^#{2,4} Deprecated models\s*$/m);
  const listed = [...new Set([...md.matchAll(/`(eleven_[a-z0-9_]+|scribe_[a-z0-9_]+|music_[a-z0-9_]+)`/g)].map((m) => m[1]))];
  if (start < 0) return { models: [], listed, problem: 'shape_changed' };
  const rest = md.slice(start).replace(/^.*\n/, '');
  const end = rest.search(/^#{1,3} /m);
  const block = end < 0 ? rest : rest.slice(0, end);
  const dated = new Map();
  let bad = 0;
  // 注意書きの「`x` model is deprecated and will be removed on **日付**」。引用（>）の行は 1 行につなぐ
  const prose = block.replace(/\n> ?/g, ' ');
  for (const m of prose.matchAll(/`([a-z0-9_]+)` model is deprecated and will be removed on \*\*([^*]+)\*\*/g)) {
    const date = parseDate(m[2]);
    if (date) dated.set(m[1], date); else bad += 1;
  }
  if ((prose.match(/will be removed on/g) ?? []).length !== dated.size + bad) bad += 1;
  const models = [];
  for (const t of tables(block)) {
    const n = col(t.head, /^Model ID$/i);
    const r = col(t.head, /replacement/i);
    if (n < 0) continue;
    for (const row of t.rows) for (const id of ids(row[n] ?? '')) models.push({ id, shutdown_date: dated.get(id) ?? null, replacements: r < 0 ? [] : ids(row[r] ?? '') });
  }
  for (const [id, date] of dated) if (!models.some((x) => x.id === id)) models.push({ id, shutdown_date: date, replacements: [] });
  return { models, listed, problem: !models.length || !listed.length ? 'shape_changed' : bad ? 'unreadable_rows' : null };
}

/* ---- 料金 ---- */

const usd = (s) => { const m = /^\$([0-9]+(?:\.[0-9]+)?)(?:\s*\/\s*(?:MTok|minute))?$/.exec(plain(s)); return m ? Number(m[1]) : null; };

export function parseOpenAiPricing(md) {
  const prices = {};
  let standardText = false;
  for (const t of tables(md)) {
    const m = col(t.head, /^model$/i);
    if (m < 0) continue;
    const i = col(t.head, /^short context input$/i);
    const o = col(t.head, /^short context output$/i);
    const est = col(t.head, /^estimated cost$/i);
    // 文字の料金の表は Standard・Fast・Batch の順に並ぶ。最初（Standard）だけを使う
    const text = i >= 0 && o >= 0 && !standardText;
    if (text) standardText = true;
    for (const row of t.rows) {
      const id = plain(row[m] ?? '').replace(/\s*\(.*\)$/, '').toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]*$/.test(id) || Object.hasOwn(prices, id)) continue;
      if (text && usd(row[i] ?? '') !== null && usd(row[o] ?? '') !== null) prices[id] = { unit: 'mtok', input: usd(row[i]), output: usd(row[o]) };
      else if (est >= 0 && /\/\s*minute$/.test(plain(row[est] ?? '')) && usd(row[est]) !== null) prices[id] = { unit: 'minute', minute: usd(row[est]) };
    }
  }
  return { prices, problem: standardText && Object.keys(prices).length >= 5 ? null : 'shape_changed' };
}

export function parseAnthropicPricing(md) {
  const prices = {};
  for (const t of tables(md)) {
    if (!/^Model pricing$/i.test(t.section)) continue;
    const m = col(t.head, /^model$/i);
    const i = col(t.head, /input tokens/i);
    const o = col(t.head, /^output tokens$/i);
    if (m < 0 || i < 0 || o < 0) continue;
    for (const row of t.rows) {
      // 「Claude Haiku 5.5 (for prompts up to 100,000 tokens)」→ claude-haiku-5-5。最初の行（低い方の段）を使う
      const id = plain(row[m] ?? '').replace(/\s*\(.*$/, '').toLowerCase().replace(/[ .]+/g, '-');
      if (!id.startsWith('claude-') || Object.hasOwn(prices, id) || usd(row[i] ?? '') === null || usd(row[o] ?? '') === null) continue;
      prices[id] = { unit: 'mtok', input: usd(row[i]), output: usd(row[o]) };
    }
  }
  return { prices, problem: Object.keys(prices).length >= 3 ? null : 'shape_changed' };
}

const PARSERS = {
  openai_deprecations: parseOpenAiDeprecations,
  openai_pricing: parseOpenAiPricing,
  anthropic_deprecations: parseAnthropicDeprecations,
  anthropic_pricing: parseAnthropicPricing,
  elevenlabs_deprecations: parseElevenLabsDeprecations,
};

/** 使っている provider の分だけ読む。投げない：失敗は problem（短い code）にして返す */
export async function loadSources(providers, opts = {}) {
  const out = {};
  for (const [key, s] of Object.entries(SOURCES)) {
    if (!providers.includes(s.provider)) continue;
    try {
      out[key] = PARSERS[key](await fetchText(s.url, opts));
    } catch (e) {
      const code = /^[a-z0-9_]{1,40}$/.test(e?.code ?? '') ? e.code : e?.name === 'TimeoutError' ? 'timeout' : 'fetch_failed';
      out[key] = { models: [], listed: [], prices: {}, problem: code };
    }
  }
  return out;
}
