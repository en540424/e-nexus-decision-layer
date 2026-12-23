/**
 * Task Hub の承認（2026-11-09・MA-24）。承認できるのは Human だけ。Decision Layer も runner も承認しない。
 *
 * 守りの中身：端末（TTY）が無い呼び出し（agent・自動化・パイプ）は承認できない／確認コード（content_digest の先頭 12 桁。show で見る）を打つ＝見た内容に対する承認／
 * 承認は digest と 24 時間の期限つき。runner は実行の直前に digest が今の内容と同じか・期限内かを見て、違えば承認待ちに戻す。
 * 限界（正直に）：同じ OS ユーザーの別 process が pty を持てば TTY は満たせる。TTY と確認コードは「非対話の自動承認」を止めるもので、強い本人確認ではない。
 * より強い本人確認（別のユーザー・別の端末・鍵・生体）は Human の判断（docs/task-hub.md §6）。
 */
import { userInfo } from 'node:os';
import { contentDigest } from './envelope.mjs';

export const APPROVAL_TTL_MS = 24 * 3_600_000;
/** 決まった直しの実行（docs/repair.md）。承認の封の原文（proof）が無いと実行役が断る＝proof の無い承認を作らない */
export const FIX_RUN_INTENT = 'fix.run';
/** 台帳の approval_ttl_minutes（無ければ 24 時間）。台帳は呼ぶ側が渡す（実行役もこの file を使う＝ここで台帳を読まない） */
export const approvalTtlMs = (entry) => (Number.isInteger(entry?.approval_ttl_minutes) ? entry.approval_ttl_minutes * 60_000 : APPROVAL_TTL_MS);
export const confirmCodeOf = (task) => String(task.content_digest).slice(0, 12);
/** 今の task の内容から計算し直した指紋（file が書き換えられていないか見る） */
export const currentDigest = (task) => contentDigest({ source: task.source, business: task.business, intent: task.intent, params: task.params });

/** 実行に Human の承認が要るか。human_required は常に。ai_check は Gateway が candidate と読んだ時だけ要らない */
export function needsApproval(task) {
  if (task.class === 'human_required' || task.class === 'forbidden') return true;
  return task.class === 'ai_check' && task.decision?.gateway?.next !== 'candidate';
}
/** 承認の状態の問題。null＝実行してよい。missing／digest_mismatch／expired／proof_missing（fix.run だけ） */
export function approvalProblem(task, nowMs) {
  const a = task.approval;
  if (!a || typeof a.digest !== 'string') return 'missing';
  if (a.digest !== currentDigest(task)) return 'digest_mismatch';
  if (!(Date.parse(a.expires_at) > nowMs)) return 'expired';
  if (task.intent === FIX_RUN_INTENT && typeof a.proof?.esig !== 'string') return 'proof_missing';
  return null;
}

function gate(store, id, { confirm, isTTY }, from = 'awaiting_approval', { card = false } = {}) {
  if (!card && isTTY !== true) return { ok: false, code: 'tty_required' };
  let task = null;
  try { task = store.readTask(id); } catch { /* 形の悪い id */ }
  if (!task) return { ok: false, code: 'not_found' };
  if (task.class === 'forbidden' || task.state === 'blocked') return { ok: false, code: 'not_approvable' };
  if (task.state !== from) return { ok: false, code: from === 'stopped' ? 'not_stopped' : 'not_awaiting' };
  if (currentDigest(task) !== task.content_digest) return { ok: false, code: 'digest_tampered' };
  if (typeof confirm !== 'string' || confirm !== confirmCodeOf(task)) return { ok: false, code: 'confirm_mismatch' };
  return { ok: true, task };
}

/**
 * via（2026-11-24・スマホからの承認の準備）：承認・却下・閉じたのが Mac の前の端末（local）か、SSH の端末（ssh＝例：iPhone から Tailscale 経由）か。
 * 記録であって本人の確かめではない（TTY と確認コードの関所は同じ）。接続元の IP・host 名は残さない。決まった 2 語の他は記録しない
 */
const VIA = new Set(['local', 'ssh']);
const viaOf = (via) => (VIA.has(via) ? { via } : {});

/** beforeRecord(task)：記録する直前（TTY・確認コードが通った後）に、承認する task を Human に見せる口。ここで見せた内容が承認の対象 */
export function approve(store, id, { confirm, actor = userInfo().username, isTTY = false, now = store.now(), beforeRecord = null, via, ttlMs = APPROVAL_TTL_MS } = {}) {
  const g = gate(store, id, { confirm, isTTY });
  if (!g.ok) return g;
  // 端末の承認には VPS の署名（esig）が無い＝実行役が必ず断る。承認できたように見せない
  if (g.task.intent === FIX_RUN_INTENT) return { ok: false, code: 'fix_run_card_only' };
  beforeRecord?.(g.task);
  const approval = { by: actor, at: new Date(now).toISOString(), digest: g.task.content_digest, expires_at: new Date(now + ttlMs).toISOString(), ...viaOf(via) };
  const t = store.transition(id, 'queued', { event: 'approved', patch: { approval }, at: now });
  return { ok: true, task: t };
}

export function reject(store, id, { confirm, actor = userInfo().username, isTTY = false, now = store.now(), via } = {}) {
  const g = gate(store, id, { confirm, isTTY });
  if (!g.ok) return g;
  const t = store.transition(id, 'rejected', { event: 'rejected_by_human', code: 'rejected_by_human', patch: { rejection: { by: actor, at: new Date(now).toISOString(), ...viaOf(via) } }, at: now });
  return { ok: true, task: t };
}

/**
 * Duet の確認カードでの承認・却下（2026-12-18・docs/duet-approval-card.md）。呼ぶのは card-approval.mjs だけで、
 * 承認の封（approval ドメインの署名）・config の許可・カードの文の一致を見終えた後。TTY は要らない（Human は claude.ai の確認カードを押した）。
 * 記録は approve と同じ transition の道・同じ digest と期限（台帳の approval_ttl_minutes・無ければ 24 時間）。by は 'human'・via は 'duet_card'。
 * proof（fix.run だけ）：開いた封の原文。実行役が署名・全文・期限を自分で確かめる材料
 */
export function approveByCard(store, id, { confirm, now = store.now(), expiresAtMs = now + APPROVAL_TTL_MS, proof = null } = {}) {
  const g = gate(store, id, { confirm }, 'awaiting_approval', { card: true });
  if (!g.ok) return g;
  const fix = g.task.intent === FIX_RUN_INTENT;
  if (fix && typeof proof?.esig !== 'string') return { ok: false, code: 'approval_not_signed' };
  const approval = { by: 'human', via: 'duet_card', at: new Date(now).toISOString(), digest: g.task.content_digest, expires_at: new Date(expiresAtMs).toISOString(), ...(fix ? { proof } : {}) };
  const t = store.transition(id, 'queued', { event: 'approved', patch: { approval }, at: now });
  return { ok: true, task: t };
}

/** from：承認待ち（既定）か、カードで承認した後でまだ queued の task（取り消し） */
export function rejectByCard(store, id, { confirm, now = store.now(), from = 'awaiting_approval' } = {}) {
  const g = gate(store, id, { confirm }, from, { card: true });
  if (!g.ok) return g;
  const t = store.transition(id, 'rejected', { event: 'rejected_by_human', code: 'rejected_by_human', patch: { rejection: { by: 'human', via: 'duet_card', at: new Date(now).toISOString() } }, at: now });
  return { ok: true, task: t };
}

/** 止まった task（stopped＝中断で再開不可）を Human が確認して閉じる：stopped → failed（dismissed_by_human）。再実行はしない（出し直すなら新しい idempotency_key）。端末と確認コードが要る */
export function dismiss(store, id, { confirm, actor = userInfo().username, isTTY = false, now = store.now(), via } = {}) {
  const g = gate(store, id, { confirm, isTTY }, 'stopped');
  if (!g.ok) return g;
  const t = store.transition(id, 'failed', { event: 'dismissed_by_human', code: 'dismissed_by_human', patch: { dismissal: { by: actor, at: new Date(now).toISOString(), ...viaOf(via) } }, at: now });
  return { ok: true, task: t };
}
