/**
 * 終わるモデルの切り替えの「準備」を Mac の Claude Code に頼む作業指示（純粋な関数）。承認されても本番は替わらない。
 */
const MAX = 1800;
const line = (s, max = 120) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, max) : '');

export function switchProposal(finding) {
  const c = finding?.candidates?.[0];
  const key = `model-switch:${line(finding?.model, 80)}:${line(finding?.shutdown_date, 10)}`;
  const others = (finding?.candidates ?? []).slice(1, 4).map((x) => `- ${line(x.label ?? x.id, 80)}（${line(x.price_note, 80)}）`);
  const prompt = [
    'モデルの切り替えの準備をしてください（準備だけ）。',
    `今のモデル：${line(finding?.model, 80)}`,
    `使い道：${line(finding?.used_by, 60)}（${line(finding?.role, 4)}）`,
    `終了日：${line(finding?.shutdown_date, 10)}`,
    c ? `勧める案：${line(c.label ?? c.id, 100)}` : '勧める案：なし（公式のページで候補を調べてから進める）',
    c ? `料金：${line(c.price_note, 100)}` : '料金：不明',
    c ? `作りの変更：${line(c.api_change, 160)}` : '',
    others.length ? `ほかの案：\n${others.join('\n')}` : '',
    '',
    'すること：',
    '1. 公式のページで終了日・候補・料金が今も同じか確かめる。違えば、そこで止めて報告する',
    '2. 試験用のデータで今のモデルと候補の結果を比べる（本物の通話の中身は使わない。有料の呼び出しは量を先に言う）',
    '3. 電話 AI の kit の repo など、使っている場所のモデル名を直し、テストを通す',
    '4. 本番へ反映する plan を作り、何が変わるか・料金がどう変わるか・戻し方を日本語で報告する',
    '',
    '決まり：この承認では何も切り替わりません。本番への反映は、作った plan への別の承認が要ります。本番の n8n の workflow や設定はこの作業で変えない。policies/models/in-use.json は、反映した後に直す。',
  ].filter((x, i, a) => x !== '' || a[i - 1] !== '').join('\n');
  return { key, prompt: prompt.length > MAX ? `${prompt.slice(0, MAX - 1)}…` : prompt };
}
