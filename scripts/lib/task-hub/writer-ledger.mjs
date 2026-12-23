/**
 * Vault の「書き込みの担当」の台帳（2026-12-23・2026-12-18 Human 決定・docs/writer-ledger.md）。
 *
 * 記録：note.record の kind "writer"（どの PC の Claude Code からも同じ鍵で出せる＝VPS の鍵の範囲を変えない）。読む：task.status の view "writers"。
 *   action start（担当する）・progress（進み具合）・release（外す）／work（作業の名前）／pc（どの PC か＝同じ鍵なので記録の中に書かせる）／scope（ファイル・範囲）／text（ひとこと）
 * 台帳は、同じ依頼元・同じ business の依頼そのものから毎回組み立てる（Task Hub の依頼は消えない）。まだ処理を待っている依頼も入れる（pending）＝
 *   書き込みは 5 分の回で走るが、担当は Mac が受け取った時（約 10 秒）から他の PC に見える。
 * 前の書き方（12/18〜：idempotency_key が vault-writer-…-start／-progress／-release の note.record）も同じ台帳に出す（pc は「不明」）。
 * 担当の記録は技術的な lock ではない（Vault の CLAUDE.md のとおり、書く直前に Git も見る）。古い担当は自動で外さず「古い」と印を付ける。
 */
export const WRITER_PCS = Object.freeze({ laptop: 'ノートPC', 'work-pc': '会社PC', 'mac-mini': 'Mac mini', other: 'その他' });
export const WRITER_ACTIONS = Object.freeze(['start', 'progress', 'release']);
/** 最後の記録（始めた・進み具合）からこの時間たったら「古い」 */
export const WRITER_STALE_MS = 6 * 3_600_000;
export const WRITER_RECENT_MS = 48 * 3_600_000;
const LEGACY = /^vault-writer-(.+?)-(start|claim|progress|release|end)(?:-?\d{0,8})?(?:-?[a-z])?$/i;
const cut = (s, n) => { const a = [...String(s ?? '')]; return a.length > n ? `${a.slice(0, n).join('')}…` : a.join(''); };
const DEAD = new Set(['rejected', 'blocked', 'expired', 'failed', 'stopped']); // 記録にならなかった依頼

const WORK = /^[a-z0-9][a-z0-9-]{2,60}$/;
/** note.record の kind "writer" の形。null＝正しい（handlers.mjs の記録と、台帳に載せる前の両方で同じ物を見る＝後で断られる記録を「担当中」に見せない） */
export function writerProblem(p) {
  if (!WRITER_ACTIONS.includes(p.action) || !WORK.test(p.work ?? '') || !Object.hasOwn(WRITER_PCS, p.pc ?? '')) return 'params_writer_fields';
  return p.action === 'start' && !(Array.isArray(p.scope) && p.scope.length) ? 'params_writer_scope' : null;
}

/** 1 件の依頼 → 台帳の出来事（担当の記録でなければ null） */
export function writerEvent(t) {
  if (t.intent !== 'note.record' || DEAD.has(t.state)) return null;
  const p = t.params ?? {};
  const base = { at: Date.parse(t.created_at), pending: t.state !== 'succeeded', text: p.text };
  if (p.kind === 'writer') return writerProblem(p) ? null : { ...base, action: p.action, work: p.work, pc: p.pc, scope: p.scope?.length ? p.scope : null };
  const m = p.kind === undefined ? LEGACY.exec(t.idempotency_key ?? '') : null;
  if (!m) return null;
  const a = m[2].toLowerCase();
  return { ...base, action: a === 'claim' ? 'start' : a === 'end' ? 'release' : a, work: m[1].toLowerCase(), pc: 'unknown', scope: null, legacy: true };
}

/**
 * 範囲の比べ方：大文字小文字・\ ・頭の ./ と / ・Vault の名前を畳む。同じか、片方がもう片方の中なら重なる。
 * 「*」は、その前までが同じなら重なる。全部・全体・空になった物は、何とでも重なる（分からない時は重なる側へ）
 */
function forms(s) {
  const base = String(s).normalize('NFKC').toLowerCase().replaceAll('\\', '/').trim();
  const file = (x) => /^(.*?\.(?:md|txt|json|jsonl|canvas|base|css|html|js|mjs|py|ps1|yml|yaml))(?![a-z0-9.])/.exec(x)?.[1] ?? x; // 「CLAUDE.md §3」「CLAUDE.md:120」「CLAUDE.md の Git 運用」
  const parts = [base, base.replace(/\s*\([^()]*\)$/, ''), ...base.split(/[,、]/).map((x) => file(x.trim()))].filter(Boolean);
  return [...new Set(parts.length ? parts : [''])].map((x) => {
    let p = x.replace(/^.*en-knowledge-vault(?=\/|$)/, ''); for (let q = null; q !== p;) { q = p; p = p.replace(/^\.?\/+/, ''); } // PC ごとの置き場所を外して Vault の中の path に
    const star = p.search(/[*?[{]/);
    if (star >= 0) return { p: p.slice(0, star), open: true };
    p = p.replace(/\/+$/, '');
    return p === '' || p === '.' || /全体|全部|すべて|^vault$|^all$/.test(p) ? { p: '', open: true } : { p, open: false };
  });
}
const hit = (a, b) => a.p === b.p || a.p.startsWith(`${b.p}/`) || b.p.startsWith(`${a.p}/`) || (a.open && b.p.startsWith(a.p)) || (b.open && a.p.startsWith(b.p));
export const overlap = (a, b) => (a ?? []).some((x) => (b ?? []).some((y) => forms(x).some((m) => forms(y).some((n) => hit(m, n)))));

/** tasks（同じ依頼元・business の物だけ渡す）→ { active, released } */
export function buildLedger(tasks, now) {
  const evs = tasks.map(writerEvent).filter((e) => e && Number.isFinite(e.at));
  // 1 回でまとめて受け取った依頼は時刻が同じになり、順番が分からない：前から担当中なら 外す → 始め、そうでなければ 始め → 外す と読む。始めの方が多ければ担当中に倒す
  const groups = new Map();
  for (const e of evs) { const k = `${e.pc}\n${e.work}`; if (!groups.has(k)) groups.set(k, new Map()); const g = groups.get(k); if (!g.has(e.at)) g.set(e.at, []); g.get(e.at).push(e); }
  const all = [];
  for (const g of groups.values()) {
    let cur = null;
    for (const at of [...g.keys()].sort((a, b) => a - b)) {
      const list = g.get(at); const of = (a) => list.filter((e) => e.action === a);
      const rel = of('release'); const starts = of('start');
      const wasOn = Boolean(cur && !cur.released_at);
      const end = () => { const e = rel.at(-1); if (cur) { cur.released_at = at; cur.last = e; } else cur = { pc: e.pc, work: e.work, scope: e.scope, since: null, released_at: at, last: e }; };
      const on = (es) => { for (const e of es) { if (!cur || cur.released_at) cur = { pc: e.pc, work: e.work, scope: e.scope, since: at, released_at: null, last: e }; else { cur.last = e; if (e.scope) cur.scope = e.scope; } } }; // 進み具合だけの記録も「担当中」に数える（抜けを見落とさない）
      if (!rel.length) on([...starts, ...of('progress')]);
      else if (wasOn ? starts.length >= rel.length : starts.length > rel.length || (starts.length && rel.every((e) => e.pending))) { end(); on([...of('progress'), ...starts]); } else { on([...starts, ...of('progress')]); end(); }
    }
    all.push(cur);
  }
  return { active: all.filter((x) => !x.released_at).sort((a, b) => b.last.at - a.last.at), released: all.filter((x) => x.released_at && now - x.released_at <= WRITER_RECENT_MS).sort((a, b) => b.released_at - a.released_at) };
}

const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());
const pcLabel = (pc) => (Object.hasOwn(WRITER_PCS, pc) ? WRITER_PCS[pc] : '不明（前の書き方の記録）');
/** 重なっている他の担当（scope が無い担当は、範囲が分からないので重なりうる物として出す） */
const clashes = (x, active) => active.filter((y) => y !== x && (!x.scope || !y.scope || overlap(x.scope, y.scope)));
const word = (v) => (typeof v === 'string' ? cut(v, 61) : null);
/** 長い範囲は、大きさが maxBytes に収まるまで短くする（重なりは短くする前の全部で見る） */
const LEVELS = [[20, 160, 160], [5, 80, 80], [2, 40, 40]];

export function writersView(tasks, now, { limit = 10, maxBytes = 9000 } = {}) {
  const { active, released } = buildLedger(tasks, now);
  const failed = tasks.filter((t) => t.intent === 'note.record' && t.params?.kind === 'writer' && DEAD.has(t.state) && now - Date.parse(t.created_at) <= 24 * 3_600_000).slice(-3);
  const make = ([scopes, scopeLen, textMax]) => ({
    view: 'writers', total: active.length,
    active: active.slice(0, limit).map((x) => {
      const age = now - x.last.at;
      const with_ = clashes(x, active);
      return {
        pc: x.pc, pc_label: pcLabel(x.pc), work: x.work, scope: x.scope ? x.scope.slice(0, scopes).map((s) => cut(s, scopeLen)) : '記録に範囲が無い（progress を見る）', ...(x.scope?.length > scopes ? { scope_more: x.scope.length - scopes } : {}),
        since: iso(x.since), updated_at: iso(x.last.at), age_min: Math.max(0, Math.round(age / 60_000)),
        stale: age > WRITER_STALE_MS, ...(age > WRITER_STALE_MS ? { label: '古い（6 時間以上 記録が無い。外し忘れかもしれない）' } : {}),
        ...(x.last.pending ? { pending: true } : {}), ...(with_.length ? { overlaps_with: with_.slice(0, 5).map((y) => `${pcLabel(y.pc)}：${y.work}`) } : {}),
        progress: cut(x.last.text, textMax),
      };
    }),
    ...(active.length > limit ? { truncated: true } : {}),
    recently_released: released.slice(0, 5).map((x) => ({ pc_label: pcLabel(x.pc), work: x.work, released_at: iso(x.released_at) })),
    ...(failed.length ? { not_recorded: failed.map((t) => ({ pc: word(t.params.pc), work: word(t.params.work), action: word(t.params.action), code: t.error?.code ?? t.code ?? t.state })) } : {}), // 断られた記録（書いた側が気づけるように）
  });
  let out; for (const l of LEVELS) { out = make(l); if (Buffer.byteLength(JSON.stringify(out), 'utf8') <= maxBytes) break; }
  return out;
}
