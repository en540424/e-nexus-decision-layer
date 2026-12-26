/**
 * MT5 の自動売買の状態を、Duet が読む状態の写し（snapshot.mjs）に出す形（2026-12-26・Human の発注・docs/claude-duet.md §8-3）。
 * 元は、この Mac の監視が 1 分ごとに書く保存ずみの file だけ（monitor-status.json と、止まり始めの時刻のための alert-state.json）。読むだけ。
 * MT5・Windows・監視の program・注文・安全装置には触れない（操作の道は無い）。
 *
 * config.snapshot.mt5 = { monitor_dir: "<監視の置き場の絶対 path>", businesses: ["<出してよい business>"] } が無ければ出さない。
 * 出すのは、この file が決めた文・時刻・数・真偽だけ（allowlist）。元の file の文字列はそのまま写さない＝口座・名前・残高・金額・path は入らない。
 * file が無い・壊れている・古い・読めない時も throw しない（ほかの欄を止めない）。読むのは別の小さな process で 3 秒まで
 * （launchd から動く node が macOS の許可待ちで固まる事があるため。t7.mjs の t7Accessible と同じ考え）。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const SCHEMA = 'atl-monitor-status-v1';
const STALE_MIN = 10; // 監視は 1 分ごと。監視の見張り（watchdog）と同じ 10 分で「古い」
const FUTURE_MIN = 2; // これより先の時刻は信じない
const READ_MS = 3000;
const LABEL = 'MT5のドル円の自動売買';
const HOW = 'When the human asks about MT5 / 自動売買, tell them lines as they are, in order. If stale is true, say first that this is old and not the current state. Read-only: nothing here can stop, resume or trade.';

/** 安全装置が働いた理由（監視の記録の code → ふつうの日本語）。載っていない code は「くわしい調べが要る」とだけ言う */
const REASONS = {
  FEED_STALE: '値段のデータが来なくなったため',
  BROKER_RECONNECT_EXHAUSTED: '証券会社とのつながりが切れて、つなぎ直しても戻らなかったため',
  BROKER_DISCONNECT_TIMEOUT: '証券会社とのつながりが長く切れていたため',
  BROKER_CONNECT_REFUSED: 'MT5につなぐのを断られたため',
  DAILY_LOSS_LIMIT: '1日の損が、決めた上限に届いたため',
  TOTAL_DRAWDOWN_LIMIT: '全体の損が、決めた上限に届いたため',
  MAX_CONSECUTIVE_LOSSES: '続けて負けた回数が、決めた上限に届いたため',
  SPREAD_ABNORMAL_REPEATED: '買う値段と売る値段の差が、大きすぎる状態が続いたため',
  SLIPPAGE_ABNORMAL: '注文した値段と実際の値段が、大きくずれたため',
  CLOCK_SKEW: 'パソコンの時計がずれていたため',
  CLOCK_ANOMALY: 'パソコンの時計がずれていたため',
  UNEXPECTED_POSITION: '覚えのない建玉が見つかったため',
  UNEXPECTED_ORDER: '覚えのない注文が見つかったため',
  POSITION_MISSING: 'あるはずの建玉が見つからなかったため',
  AMBIGUOUS_ACK: '注文が通ったかどうかを確かめられなかったため',
  DUPLICATE_KEY: '同じ注文の重なりが見つかったため',
  DUPLICATE_ORDER: '同じ注文の重なりが見つかったため',
  PROTECTIVE_STOP_FAILED: '損切りの注文を置けなかったため',
  UNCLEAN_RESTART: '前の回が正しく終わらないまま、動き直したため',
  STATE_MISSING: '新しく始めたばかりのため（最初は必ず止まった状態で始まります）',
  WARMUP_SHORT: '準備に使う過去の値段が足りなかったため',
  UNHANDLED_EXCEPTION: 'プログラムに思わぬエラーが出たため',
  RESEARCH_PERIOD_ENDED: '決めた期間が終わったため',
  RESEARCH_BUDGET_EXHAUSTED: '使ってよい損の上限に届いたため',
  RESEARCH_CONSECUTIVE_LOSSES: '続けて負けた回数が、決めた上限に届いたため',
};
const reasonText = (code) => {
  if (typeof code !== 'string') return null;
  if (Object.hasOwn(REASONS, code)) return REASONS[code];
  if (/^(CHECKPOINT|LEDGER|KEY_STORE|STATE)_/.test(code)) return '記録のファイルに問題が見つかったため';
  return null;
};

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);
const count = (v) => (Number.isInteger(v) && v >= 0 && v < 100_000 ? v : null);
const ms = (v) => { const t = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };
const iso = (t) => (t === null ? null : new Date(t).toISOString().replace('.000Z', 'Z'));

/** 日本時間の「12月7日 8:45」。年が今と違う時だけ年を付ける。withTime が false なら日付だけ */
export function jst(t, now, withTime = true) {
  const d = new Date(t + 9 * 3_600_000);
  const y = d.getUTCFullYear() === new Date(now + 9 * 3_600_000).getUTCFullYear() ? '' : `${d.getUTCFullYear()}年`;
  return `${y}${d.getUTCMonth() + 1}月${d.getUTCDate()}日${withTime ? ` ${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, '0')}` : ''}`;
}

/** 為替の市場の土日の休み：New York の金曜 17:00〜日曜 17:00（祝日は見分けない） */
export function weekendClosed(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(new Date(now)).map((x) => [x.type, x.value]));
  const h = Number(p.hour);
  return p.weekday === 'Sat' || (p.weekday === 'Fri' && h >= 17) || (p.weekday === 'Sun' && h < 17);
}

/** { ok, data } か { ok:false, code }。code：missing（無い）・blocked（時間切れ）・unreadable（読めない・大きすぎる）・broken（JSON でない） */
export function readJsonFile(file, { spawn = spawnSync, maxBytes = 512 * 1024 } = {}) {
  let r;
  try { r = spawn('/bin/cat', [file], { encoding: 'utf8', timeout: READ_MS, killSignal: 'SIGKILL', maxBuffer: maxBytes, env: { LC_ALL: 'C' } }); } catch { return { ok: false, code: 'unreadable' }; }
  if (r?.error?.code === 'ETIMEDOUT') return { ok: false, code: 'blocked' };
  if (!r || r.error || r.status !== 0) return { ok: false, code: /No such file/i.test(String(r?.stderr ?? '')) ? 'missing' : 'unreadable' };
  try {
    const j = JSON.parse(r.stdout);
    return j && typeof j === 'object' && !Array.isArray(j) ? { ok: true, data: j } : { ok: false, code: 'broken' };
  } catch { return { ok: false, code: 'broken' }; }
}

const CHECK_MONITOR = 'Claude Code に「MT5の監視を見て」と頼んでください';
const PROBLEM = {
  missing: '監視の記録のファイルが見つかりません',
  blocked: '監視の記録のファイルを開けませんでした（Macの許可待ちかもしれません）',
  unreadable: '監視の記録のファイルを読めませんでした',
  broken: '監視の記録のファイルが壊れているか、形が変わっています',
  config_invalid: 'この欄の設定が正しくありません',
  view_failed: '監視の記録をまとめる所でエラーが出ました',
};
function unknownView(code) {
  return {
    label: LABEL, state: 'unknown', problem: code, made_at: null, age_min: null, stale: true,
    action: { needed: true, what: CHECK_MONITOR },
    lines: [`${LABEL}：今の状態は分かりません。${PROBLEM[code]}。売買が止まったという意味ではありません。`, `えんさんの操作：${CHECK_MONITOR}。`],
    how_to_read: HOW,
  };
}

/** 取引の勝ち負け（金額は出さない） */
const outcome = (v) => { const n = typeof v === 'string' || typeof v === 'number' ? Number(v) : NaN; return v === '' || !Number.isFinite(n) ? '未確定' : n > 0 ? '勝ち' : n < 0 ? '負け' : '引き分け'; };

/** この運用の取引の回数（決済まで終わった分）と最後の取引。この運用にまだ無ければ、口座の記録の最後の取引を「この運用の外」として添える */
function tradesOf(d) {
  const p = obj(d.pnl);
  const ok = p.available === true;
  const since = ok ? ms(p.since) : null;
  const n = ok ? count(p.trade_count) : null;
  const lt = obj(p.last_trade);
  if (ok && ms(lt.exit_at) !== null) return { since, count: n, last: { closed_at: ms(lt.exit_at), result: lt.status === 'UNPRICED' ? '未確定' : outcome(lt.realized), scope: 'this_run' } };
  let last = null;
  if (n === 0) {
    for (const t of list(obj(d.trade_journal).trades)) {
      const at = ms(t.exit_at);
      if (at !== null && (last === null || at > last.closed_at)) last = { closed_at: at, result: outcome(t.net), scope: since !== null && ms(t.entry_at) !== null && ms(t.entry_at) < since ? 'before_this_run' : 'outside_this_run' };
    }
  }
  return { since, count: n, last };
}

/** 安全装置。止まり始めは、監視の知らせの記録（alert-state.json）の since と、記録の時刻の早い方（記録の時刻は、理由が変わるたびに新しくなるため） */
function safetyOf(d, readOk, alert) {
  const k = obj(d.kill_switch);
  const c = obj(obj(obj(alert).conditions).KILL_SWITCH_TRIPPED);
  const seen = c.alerted === true ? ms(c.since) : null;
  if (readOk && k.state === 'TRIPPED') {
    const at = ms(k.at);
    const known = [at, seen].filter((x) => x !== null);
    return { stopped: true, since: known.length ? Math.min(...known) : null, since_is_exact: seen !== null, reason: reasonText(k.reason), reason_at: at, reason_replaced: at !== null && seen !== null && at > seen };
  }
  const r = obj(d.research);
  if (readOk && r.stopped === true) return { stopped: true, since: ms(r.stopped_at), since_is_exact: true, reason: reasonText(Array.isArray(r.stop_codes) ? r.stop_codes[0] : null), reason_at: ms(r.stopped_at), reason_replaced: false };
  if (readOk && k.state === 'ARMED') return { stopped: false, since: null };
  if (!readOk && seen !== null) return { stopped: true, since: seen, since_is_exact: true, reason: null, last_read: true }; // 今の回は読めない：最後に読めた時の事だけ
  return { stopped: null, since: null };
}

function priceOf(d, readOk, now) {
  const b = obj(obj(d.latest_bars).H1);
  const last = readOk ? ms(b.close_time) : null;
  if (!readOk || last === null) return { status: 'unknown', last };
  if (weekendClosed(now)) return { status: 'market_closed', last };
  return { status: { ON_TIME: 'arriving', DELAYED: 'late', FEED_STALE: 'not_arriving' }[b.status] ?? 'unknown', last };
}

/** 今の建玉の数。MT5 の口座の数（新しい時だけ）を先に、無ければ program の記録の数 */
function positionsOf(d, readOk) {
  if (!readOk) return { n: null, mismatch: false };
  const a = obj(d.account_summary);
  const broker = a.available === true && a.state === 'FRESH' ? count(a.open_positions_broker) : null;
  const p = obj(d.position);
  const own = p.state === 'OPEN' || p.state === 'FLAT' ? count(p.count) : null;
  return { n: broker ?? own, mismatch: broker !== null && own !== null && broker !== own };
}

export function buildMt5View(d, alert, now) {
  const made = ms(d.generated_at);
  if (d.schema !== SCHEMA || made === null) return unknownView('broken');
  const age = Math.round((now - made) / 60_000);
  const stale = age > STALE_MIN || age < -FUTURE_MIN;
  const readOk = obj(d.collection).status === 'OK';
  const run = readOk ? { RUNNING: true, STOPPED: false, STALE: null }[d.runtime_status] ?? null : null;
  const noAnswer = readOk && d.runtime_status === 'STALE';
  const safety = safetyOf(d, readOk, alert);
  const price = priceOf(d, readOk, now);
  const pos = positionsOf(d, readOk);
  const trades = tradesOf(d);
  const term = obj(d.terminal);
  const cut = readOk && obj(term.connection).state === 'DISCONNECTED';
  const off = readOk && run === true && obj(term.autotrading).state === 'OFF';
  const gone = readOk && term.processes === 0;
  const bare = readOk && obj(d.position).state === 'OPEN' && list(obj(d.position).positions).some((p) => !p.stop_loss);
  const T = (t, withTime = true) => jst(t, now, withTime);

  const state = stale || (!readOk) ? 'unknown' : noAnswer ? 'no_answer' : run === false ? 'program_stopped' : run === null ? 'unknown' : safety.stopped === true ? 'stopped_by_safety' : 'running';

  // えんさんの操作：急ぐ順に 2 つまで
  const todo = [];
  if (stale) todo.push(CHECK_MONITOR);
  else if (readOk) {
    if (bare) todo.push('建玉に損切りの注文が見つかりません。すぐにMT5の画面で確かめてください');
    if (pos.mismatch) todo.push('MT5の建玉の数と、プログラムの記録が合っていません。Claude Code に調べてもらってください');
    if (gone) todo.push('MT5の画面が開いていないようです。Windowsの画面で確かめてください');
    else if (cut) todo.push('MT5が証券会社とつながっていません。MT5の画面でログインを確かめてください');
    if (off) todo.push('MT5の自動売買のボタンがオフです。オンにするかを決めてください');
    if (run === false || noAnswer) todo.push('自動売買のプログラムが動いていません。Claude Code に「MT5の自動売買が止まった理由を見て」と頼んでください');
    else if (safety.stopped === true) todo.push('取引を再開したい時だけ、Claude Code に「MT5の再開の準備をして」と頼んでください（前に使った解除のファイルは、準備ができるまで開かない）。止めたままでよければ、何もしなくて大丈夫です');
  }
  const what = todo.length ? todo.slice(0, 2).join('。次に、') : null;

  const lines = [];
  if (stale) lines.push(`【古い情報です】${T(made)}に作られた物です。今の状態は分かりません。下は、その時の状態です。`);
  if (!readOk) {
    const ok = ms(obj(d.collection).last_ok_at);
    lines.push(`${LABEL}：この回は、監視がMT5の側を読めませんでした。売買が止まったという意味ではありません${ok === null ? '' : `（最後に読めたのは${T(ok)}）`}。たいてい次の回で戻ります。`);
  } else {
    const head = noAnswer ? 'プログラムから返事がありません' : run === false ? 'プログラムが止まっています' : run === null ? '動いているか分かりません' : safety.stopped === true ? 'プログラムは動いていますが、安全装置が働いて、新しい取引は止まっています' : safety.stopped === false ? '動いています。安全装置では止まっていません' : '動いています。安全装置の状態は分かりません';
    lines.push(`${LABEL}：${head}。`);
  }
  if (safety.stopped === true) {
    const from = safety.since === null ? '止まった日時は記録にありません' : `止まったのは${T(safety.since)}ごろ${safety.since_is_exact ? '' : '（もっと前から止まっていたかもしれません）'}`;
    const why = safety.last_read ? '（最後に読めた時の記録）' : safety.reason === null ? '。理由は、くわしい調べが要ります' : safety.reason_replaced ? `。今の記録にある理由は、${safety.reason}（${T(safety.reason_at)}に付いた理由。最初に止まった時の理由は、この情報には残っていません）` : `。理由は、${safety.reason}`;
    lines.push(`安全装置：${from}${why}。`);
  }
  const lastBar = price.last === null ? '' : `最後は${T(price.last)}`;
  if (price.status !== 'unknown') lines.push(`値段のデータ：${stale ? lastBar : { arriving: `届いています（${lastBar}）`, late: `遅れています（${lastBar}）`, not_arriving: `届いていません（${lastBar}）。祝日などで市場が休みのこともあります`, market_closed: `土日で市場が休みなので、今は届きません（${lastBar}）` }[price.status]}。`);
  else lines.push('値段のデータ：届いているか分かりません。');
  lines.push(pos.n === null ? '今の建玉：分かりません。' : `${stale ? 'その時' : '今'}の建玉：${pos.n}。`);
  const lt = trades.last;
  const lastText = lt === null ? '' : lt.scope === 'this_run' ? `最後の取引は${T(lt.closed_at)}で、${lt.result}。` : `最後の取引は${T(lt.closed_at)}で、${lt.result}（${lt.scope === 'before_this_run' ? 'この運用を始める前の取引' : 'この運用の外の取引'}）。`;
  lines.push(trades.count === null ? '取引の回数：分かりません。' : `${trades.since === null ? 'この運用の取引' : `${T(trades.since, false)}からの取引`}：${trades.count}回（終わった取引）。${lastText}`);
  lines.push(`えんさんの操作：${what === null ? (readOk ? '要りません' : '今は要りません。何回も続く時は、' + CHECK_MONITOR) : what}。`);
  if (!stale) lines.push(`この情報は${T(made)}に作られました。`);

  return {
    label: LABEL, state, made_at: iso(made), age_min: Math.max(0, age), stale,
    program_running: run,
    safety: { stopped: safety.stopped, since: iso(safety.since) },
    price_data: { status: price.status, last_at: iso(price.last) },
    open_positions: pos.n,
    trades: { since: iso(trades.since), count: trades.count, last: lt === null ? null : { closed_at: iso(lt.closed_at), result: lt.result, scope: lt.scope } },
    action: { needed: what !== null, what },
    lines, how_to_read: HOW,
  };
}

/** 写しに入れる欄。設定が無い・その business に出さない時は undefined。何があっても throw しない */
export function mt5View(config, business, now = Date.now(), { read = readJsonFile } = {}) {
  const c = config?.snapshot?.mt5;
  if (!c || typeof c !== 'object' || !Array.isArray(c.businesses) || !c.businesses.includes(business)) return undefined;
  if (typeof c.monitor_dir !== 'string' || !path.isAbsolute(c.monitor_dir)) return unknownView('config_invalid');
  try {
    const s = read(path.join(c.monitor_dir, 'monitor-status.json'));
    if (!s.ok) return unknownView(Object.hasOwn(PROBLEM, s.code) ? s.code : 'unreadable');
    const a = read(path.join(c.monitor_dir, 'alert-state.json'));
    return buildMt5View(s.data, a.ok ? a.data : null, now);
  } catch { return unknownView('view_failed'); }
}

/** 本文が上限を超えそうな時の短い形（そのまま伝える文・作った時刻・古い印・操作の要否だけ） */
export function shortenMt5(v) {
  return { label: v.label, state: v.state, made_at: v.made_at, stale: v.stale, action: { needed: v.action?.needed === true }, lines: v.lines };
}
