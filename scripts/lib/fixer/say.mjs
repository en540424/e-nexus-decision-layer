/**
 * カードに出る「人が読む文」（docs/repair.md §4「plan」）。作るのは実行役だけで、VPS やひな形の文をそのまま入れない。
 * Task Hub の envelope が NFKC で整えるので、ここで整えた形にしておく（押した後で文が変わると、カードが一致しない）。
 */
import { hasSecretShape } from '../task-hub/envelope.mjs';
import { fail } from './util.mjs';

export const SAY_MAX_LINE = 200;
export const SAY_MAX_TOTAL = 2500;
/** 台帳の fix.run の params_schema（say の maxItems）と同じ */
export const SAY_MAX_LINES = 30;
const HIDDEN = /(?! )[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Cs}\p{Zl}\p{Zp}\p{Zs}\p{Default_Ignorable_Code_Point}\u2800]/u;

/** NFKC にして、長い行は続きの行へ分け、決まりに合わなければ plan を作らない */
export function composeSay(lines) {
  if (!Array.isArray(lines) || !lines.length) fail('say_invalid');
  const out = [];
  for (const line of lines) {
    if (typeof line !== 'string') fail('say_invalid');
    const chars = [...line.normalize('NFKC')];
    while (chars.length) {
      let part = '';
      while (chars.length && part.length + chars[0].length <= SAY_MAX_LINE) part += chars.shift();
      out.push(part);
    }
  }
  if (out.length > SAY_MAX_LINES || out.join('\n').length > SAY_MAX_TOTAL) fail('plan_too_large');
  for (const l of out) {
    if (l !== l.normalize('NFKC') || !l.isWellFormed() || HIDDEN.test(l) || /[0-9a-fA-F]{32,}/.test(l) || hasSecretShape(l)) fail('say_invalid');
  }
  return out;
}

/** VPS の失敗の code のうち、人が次にすることが変わる物。文は実行役が書く */
export const VPS_CODE_SAY = Object.freeze({
  bind_address_missing: 'サーバーのネットワーク(Tailscale)の番号がまだ付いていないので、起動し直しても直らない。Claude Code と一緒に見る',
  start_failed: '【注意】n8n を起動できず、今は止まっている。電話の受付も止まっている。すぐに Claude Code と一緒に直す',
});

/** 「前の状態へ戻す」はどの時点へ戻るのかを必ず見せる（控えは何週間も前の物でありうる） */
export const snapshotLine = (at) => `戻す先: ${jst(at)}に取った控え`;

export const SELFTEST_SAY = Object.freeze(['何も変えない。承認の道が通るかだけを確かめる', '実行しても、サーバー・電話の受付・データはどれも変わらない']);

const VERDICT = {
  healthy: '正常に動いている', unbound: '動いているが、外からつながる口が開いていない', blocked: '動いているが、通信がさえぎられている',
  notready: '起動しているが、まだ応答できない', missing: '入れ物(箱)が見つからない',
};
/** VPS は HTTP の status（0 は応答なし）を返す */
const yesNo = (v) => (v === true || v === 200 ? 'あり' : v === false || v === 0 ? 'なし' : Number.isInteger(v) ? `あり(正常ではない ${v})` : '分からない');
const since = (iso) => jst(Date.parse(iso));
function jst(t) {
  if (!Number.isFinite(t)) return '分からない';
  const d = new Date(t + 9 * 3_600_000);
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${d.getUTCHours()}時${String(d.getUTCMinutes()).padStart(2, '0')}分(日本時間)`;
}

export function vpsSay(action, s) {
  const restarts = Number.isSafeInteger(s.container.restarts) ? `、自分で起動し直した回数 ${s.container.restarts}回` : '';
  return [
    action === 'n8n.restart'
      ? '電話の受付などを動かしている n8n を、起動し直す'
      : '電話の受付などを動かしている n8n の入れ物(箱)を、同じ版・同じ設定・同じデータで作り直す',
    `今の様子: ${VERDICT[s.verdict]}`,
    `応答: 箱の中からは${yesNo(s.reach.inside)}、サーバーからは${yesNo(s.reach.host)}`,
    `今の箱が動き始めた時: ${since(s.container.started_at)}${restarts}`,
    '変わらない物: n8n の版、設定、自動の流れ(workflow)、これまでのデータ',
    '始める前に控えを取る',
    // n8n は控えを取る間も止まる。何分かは分からないので約束しない
    '作業の間は n8n につながらない(控えを取る時間を含めて数分。その間の電話の受付も止まる)',
    ...(Number.isSafeInteger(s.data_mb) ? [`控えるデータの大きさ: 約 ${s.data_mb} MB`] : []),
    '失敗した時: そこで止めて結果を知らせる。控えは残る。同じ承認で自動のやり直しはしない',
  ];
}

/** 電話 AI は kit が作った行（危ない物が先・プログラムの変更の数も kit が数える）を、前後の決まった行で挟む */
export function phoneSay(action, kitLines, snapshotAt = null) {
  return [
    action === 'phone.deploy' ? '電話AI(電話の受付)の中身を書き換える' : '電話AI(電話の受付)を、前の書き込みの直前の状態へ戻す',
    ...(action === 'phone.rollback' ? [snapshotLine(snapshotAt)] : []),
    ...kitLines,
    '書く前に、今の状態の控えを取る。失敗した時に自動で戻すのは、この控えから',
  ];
}
