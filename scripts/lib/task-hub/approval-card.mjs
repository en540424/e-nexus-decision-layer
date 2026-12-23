/**
 * 承認の確認カードの文（2026-12-18・docs/duet-approval-card.md）。Mac が task を承認待ちにした時、依頼元（Duet）へ返す状態に
 * `approval: { confirm_code, card, how }` として載せる。Human は claude.ai の確認カード（approve_task の引数）でこの文を読んで押す。
 * Mac は承認の封を受けた時に、同じ関数で作り直した文と**一字違わず**同じかを見る（task の中身が変われば文も変わる＝古い承認は通らない）。
 *
 * 決まった形（日本語・4500 字まで）：何を・どこで・何が変わるか（台帳の card。無ければ intent と分類から作る）／業務／中身（params。キー順固定・見えない文字は \uXXXX・
 * **全文**。入りきらない中身は切らずに「カードでは承認できない」と書く）／確認コード（先頭 12 桁）と content_digest の全部（64 桁＝カードが同じなら中身も同じ）／期限。
 * 期限は台帳の approval_ttl_minutes（無ければ 24 時間）。fix.run（2026-12-23・docs/repair.md）だけは 1 行目が「【直し】…」で、実行役の書いた say を行で先に見せる。
 * 他の intent のカードは必ず「何を：」で始まる＝台帳の文や params で「【直し】」を 1 行目に作れない。実行役は台帳を絞ったこの module の写しを使う。
 * 見えない文字・キー順固定の処理は scripts/task-hub.mjs の show と同じ物（ここが正本で、show はここから読む）。
 */
import { readFileSync } from 'node:fs';
import { FIX_RUN_INTENT, approvalTtlMs, confirmCodeOf } from './approval.mjs';
import { FIX_CARD_HEAD } from './wire.mjs';

export const CARD_MAX_CHARS = 4500;
/** カードの UTF-8 の大きさの上限（状態の封の本文 16 KiB に収める）。これを越える中身はカードで承認できない */
export const CARD_MAX_BYTES = 12_000;

/** キーの順を固定した複製（確認コードの対象と同じ並びで全文を見せる） */
export function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}
// 見えない・紛らわしい文字：制御・書式（bidi・零幅）・未割り当て・私用・サロゲート・行／段落区切り・空白類（U+0020 と構造の改行は除く）・既定で無視される文字・点字の空白
const HIDDEN = /(?![ \n])[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Cs}\p{Zl}\p{Zp}\p{Zs}\p{Default_Ignorable_Code_Point}⠀]/gu;
const units = (ch) => [...ch].map((c) => c.codePointAt(0)).flatMap((cp) => (cp > 0xffff ? [0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff)] : [cp]));
/** JSON 文字列の見えない文字を \uXXXX にして、画面に隠れる物を残さない */
export const escapeHidden = (text) => text.replace(HIDDEN, (ch) => units(ch).map((u) => `\\u${u.toString(16).padStart(4, '0')}`).join(''));
/** 承認の対象（params）の全文。キー順固定・見えない文字は escape 済み */
export const fullParams = (t) => escapeHidden(JSON.stringify(sortKeys(t.params), null, 2));

let defaultCatalog = null;
/** 既定の台帳（policies/task-hub/intents.json）を読むだけ（検査は policy.loadCatalog の仕事）。store の outbox が使う */
function readDefaultCatalog() {
  if (defaultCatalog === null) {
    try { defaultCatalog = JSON.parse(readFileSync(new URL('../../../policies/task-hub/intents.json', import.meta.url), 'utf8')); } catch { defaultCatalog = { intents: {} }; }
  }
  return defaultCatalog;
}

const line = (v, max) => [...String(v).replace(/[\u0000-\u001f\u007f]/g, ' ')].slice(0, max).join('');
const CLASS_JA = { human_required: 'Human の承認が要る依頼', ai_check: 'AI の確認の後に Human の承認が要る依頼', auto: '承認の要らない依頼', forbidden: '禁止の依頼' };

/** カードの文の 3 行（何を・どこで・何が変わるか）。台帳の card があればそれ、無ければ intent・分類・note から一般の文 */
function cardLines(task, entry) {
  const c = entry?.card;
  if (c && typeof c.what === 'string' && typeof c.where === 'string' && typeof c.changes === 'string') return [line(c.what, 200), line(c.where, 200), line(c.changes, 300)];
  const note = typeof entry?.note === 'string' && entry.note ? `（${line(entry.note, 150)}）` : '';
  return [
    `${line(task.intent, 96)} を実行する${note}`,
    'Mac mini・Task Hub',
    `${CLASS_JA[task.class] ?? '承認が要る依頼'}。実行すると、下の「中身」のとおりに Mac で処理される。台帳に説明が無い依頼なので、中身をよく読むこと`,
  ];
}

const fitsCard = (text) => [...text].length <= CARD_MAX_CHARS && Buffer.byteLength(text, 'utf8') <= CARD_MAX_BYTES;

/** 期限の行。台帳に approval_ttl_minutes が無い intent は今までと 1 字も変えない */
function expiryLine(entry) {
  const minutes = approvalTtlMs(entry) / 60_000;
  return `期限：承認から ${minutes % 60 === 0 ? `${minutes / 60} 時間` : `${minutes} 分`}`;
}

/** say の 1 行。改行も \uXXXX にして必ず「・」で始める＝say でカードの別の行を作れない */
const sayLine = (s) => `・${escapeHidden(s).replaceAll('\n', '\\u000a')}`;

/**
 * fix.run の先頭の行（1 行目の決まった形＋ say）と、「中身」に出す params。say は上に読める形で出すので中身からは除く。
 * say が文字列の配列でない時は除かない（カードから消える項目を作らない）
 */
function fixParts(task) {
  if (task.intent !== FIX_RUN_INTENT) return { head: [], shown: task };
  const { say, ...rest } = task.params ?? {};
  const readable = Array.isArray(say) && say.every((s) => typeof s === 'string');
  return {
    head: [`${FIX_CARD_HEAD}${task.params?.action === 'selftest' ? '試験（何も変えない）' : '本番を変える'}`, ...(readable ? say.map(sayLine) : [])],
    shown: readable ? { ...task, params: rest } : task,
  };
}

/** 全文のカード（切らない）。大きすぎれば null */
function fullCard(task, catalog) {
  const entry = catalog?.intents?.[task.intent] ?? null;
  const [what, where, changes] = cardLines(task, entry);
  const { head, shown } = fixParts(task);
  const text = [
    ...head,
    `何を：${what}`,
    `どこで：${where}`,
    `何が変わるか：${changes}`,
    `業務：${line(task.business, 48)}`,
    '中身（全文）：',
    fullParams(shown),
    `確認コード：${confirmCodeOf(task)}`,
    `指紋（content_digest の全部）：${String(task.content_digest)}`,
    expiryLine(entry),
  ].join('\n');
  return fitsCard(text) ? text : null;
}

/** 中身が長すぎてカードに全文が入らない task（カードでは承認できない＝Mac の端末の show で読む） */
export const cardTooLong = (task, catalog = readDefaultCatalog()) => fullCard(task, catalog) === null;

/** 確認カードの文。task と台帳から決まる（時刻・乱数は入れない）。中身は切らない：入らなければ「端末で」と書くだけの文（承認には使えない） */
export function approvalCard(task, catalog = readDefaultCatalog()) {
  return fullCard(task, catalog) ?? [
    `何を：${line(task.intent, 96)}（業務：${line(task.business, 48)}）`,
    '中身が長すぎて、確認カードに全文を出せない。カードでは承認できない。',
    'Mac mini の端末で node scripts/task-hub.mjs show <task_id> を読んで、そこで承認する。',
    `確認コード：${confirmCodeOf(task)}`,
  ].join('\n');
}

/** この task の承認の確認カードを使ってよいか（台帳が card_approval: false で外していない・禁止でない） */
export function cardApprovable(task, catalog = readDefaultCatalog()) {
  return task.class !== 'forbidden' && catalog?.intents?.[task.intent]?.card_approval !== false && !cardTooLong(task, catalog);
}

export const APPROVAL_HOW_TOO_LONG = 'This task is too long for a confirmation card. It cannot be approved here; ask the human to read and approve it at the terminal of the private machine (node scripts/task-hub.mjs show <task_id>).';
export const APPROVAL_HOW = 'Only if the human explicitly asks in this conversation to approve or reject this task: call approve_task (or reject_task) with task_ref, confirm_code and card exactly as given here. The human confirms in Claude\'s confirmation card. Never call it on your own initiative. If result.approval_error is present the approval was refused; tell the human the code.';

/** fix.run のカードは中身（何が起きるか）を依頼元がまとめ直さない */
const FIX_HOW = ' This is a repair card: read its first lines to the human aloud, verbatim and in full, before asking; never summarize them.';

/** outbox・状態の写しに載せる approval の塊。カードを使えない task には無し */
export function approvalNotice(task, catalog) {
  if (task.state !== 'awaiting_approval' || task.class === 'forbidden' || catalog?.intents?.[task.intent]?.card_approval === false) return null;
  if (cardTooLong(task, catalog)) return { confirm_code: confirmCodeOf(task), card: approvalCard(task, catalog), how: APPROVAL_HOW_TOO_LONG, card_approvable: false };
  return { confirm_code: confirmCodeOf(task), card: approvalCard(task, catalog), how: task.intent === FIX_RUN_INTENT ? APPROVAL_HOW + FIX_HOW : APPROVAL_HOW };
}
