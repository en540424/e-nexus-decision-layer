/**
 * Duet の確認カードでの承認の取り込み（2026-12-18・docs/duet-approval-card.md）。承認の封（wire.mjs の kind: 'approval'・approval ドメインの署名）だけが入口。
 * 通常の依頼の封（submit_task）は task にしかならず、承認にならない＝AI が submit_task で承認を作る道は無い。
 *
 * 通す順（どこで外れても理由のコードだけ。値・カードの文は audit に書かない）：
 *   本文の形（余計な項目は拒否）→ (source, task_ref) の task を探す → config.card_approval（enabled・sources）→ 承認待ちで禁止・blocked でない →
 *   digest が今の内容と同じ → 台帳が card_approval: false にしていない → 確認コード → カードの文が作り直した物と一字違わず同じ → approveByCard／rejectByCard
 * 外れた時は task を承認待ちのまま残し、依頼元へ approval_error のコードを返す（task が見つかった時だけ）。
 */
import { FIX_RUN_INTENT, approvalTtlMs, approveByCard, currentDigest, confirmCodeOf, rejectByCard } from './approval.mjs';
import { CARD_MAX_CHARS, approvalCard, cardTooLong } from './approval-card.mjs';
import { TASK_REF_RE } from './wire.mjs';

const BODY_KEYS = ['card', 'confirm_code', 'decision', 'task_ref', 'v'];
const CARD_BAD_CHARS = /[\u0000-\u0009\u000b-\u001f\u007f]/;

/** 本文の厳密な検査。{ ok, body } か { ok:false } */
export function parseApprovalBody(text) {
  let b;
  try { b = JSON.parse(text); } catch { return { ok: false }; }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { ok: false };
  if (Object.keys(b).sort().join(',') !== BODY_KEYS.join(',')) return { ok: false };
  if (b.v !== 1 || typeof b.task_ref !== 'string' || !TASK_REF_RE.test(b.task_ref)) return { ok: false };
  if (b.decision !== 'approve' && b.decision !== 'reject') return { ok: false };
  if (typeof b.confirm_code !== 'string' || !/^[0-9a-f]{12}$/.test(b.confirm_code)) return { ok: false };
  if (typeof b.card !== 'string' || b.card.length < 1 || [...b.card].length > CARD_MAX_CHARS || CARD_BAD_CHARS.test(b.card)) return { ok: false };
  return { ok: true, body: b };
}

/** 承認の封 1 つ（openRecord と nonce の後）を処理する。{ ok, code?, task_id?, decision? } */
export function processCardApproval(record, { store, policy, now = Date.now() }) {
  const done = (res, task = null) => {
    store.audit({ task_id: task?.task_id ?? null, event: res.ok ? 'card_approval' : 'card_approval_refused', state: task?.state ?? null, code: res.ok ? res.decision : res.code }, now);
    if (!res.ok && task && ['awaiting_approval', 'queued'].includes(task.state)) { try { store.approvalNotice(task, { error: res.code }, Math.max(now, Date.parse(task.updated_at) + 1)); } catch { /* 知らせが書けなくても拒否は拒否 */ } }
    return res.ok ? { ...res, task_id: task.task_id } : { ...res, ...(task ? { task_id: task.task_id } : {}) };
  };
  const parsed = parseApprovalBody(record.body);
  if (!parsed.ok) return done({ ok: false, code: 'approval_body_invalid' });
  const b = parsed.body;
  let task = null;
  try { task = store.findByKey(record.source, b.task_ref); } catch { /* 形の悪い鍵 */ }
  if (!task) return done({ ok: false, code: 'not_found' });
  // 承認を押した時刻（VPS の時計＝封の received_at）から 24 時間（台帳の approval_ttl_minutes があればその長さ）。古い封は受けない（Mac の取り込みの遅れで期限が延びない）。task を探した後＝依頼元へ approval_error を返せる
  const ttlMs = approvalTtlMs(policy.entry(task.intent));
  if (!(now - record.received_at < ttlMs)) return done({ ok: false, code: 'approval_too_old' }, task);
  const cfg = policy.config.card_approval;
  if (!cfg || cfg.enabled !== true) return done({ ok: false, code: 'card_approval_disabled' }, task);
  if (!cfg.sources.includes(record.source) || !policy.config.sources[record.source]?.channels?.includes(record.channel) || task.channel !== record.channel) return done({ ok: false, code: 'card_approval_source_not_allowed' }, task);
  if (task.class === 'forbidden' || task.state === 'blocked') return done({ ok: false, code: 'not_approvable' }, task);
  // 承認の後でまだ走っていない（queued）task への却下は取り消し（承認 → 却下の順で届いた時）。端末で承認した queued の task にも同じく効く
  const cancel = b.decision === 'reject' && task.state === 'queued' && task.approval && typeof task.approval.digest === 'string';
  // 同じ中身の承認がもう済んでいる（二重の承認）：何も変えず成功として返す（誤った approval_error を依頼元へ出さない）
  const dup = b.decision === 'approve' && ['queued', 'running', 'retry_wait', 'succeeded'].includes(task.state) && task.approval?.digest === task.content_digest;
  if (task.state !== 'awaiting_approval' && !cancel && !dup) return done({ ok: false, code: 'not_awaiting' }, task);
  if (currentDigest(task) !== task.content_digest) return done({ ok: false, code: 'digest_tampered' }, task);
  if (policy.entry(task.intent)?.card_approval === false) return done({ ok: false, code: 'not_card_approvable' }, task);
  if (cardTooLong(task, policy.catalog)) return done({ ok: false, code: 'not_card_approvable_too_long' }, task);
  if (b.confirm_code !== confirmCodeOf(task)) return done({ ok: false, code: 'confirm_mismatch' }, task);
  if (b.card !== approvalCard(task, policy.catalog)) return done({ ok: false, code: 'card_mismatch' }, task);
  if (dup) return done({ ok: true, decision: 'approve', already_approved: true, state: task.state }, task);
  // fix.run の承認は VPS の 2 つ目の署名が要る（docs/repair.md §3）。無ければ承認待ちのまま（実行役が断るので「承認した」と見せない）
  if (b.decision === 'approve' && task.intent === FIX_RUN_INTENT && typeof record.esig !== 'string') return done({ ok: false, code: 'approval_not_signed' }, task);
  const proof = task.intent === FIX_RUN_INTENT ? { channel: record.channel, source: record.source, received_at: record.received_at, nonce: record.nonce, body: record.body, esig: record.esig } : null;
  // 通知の時刻は task の前の更新より必ず大きく（板は同じ updated_at なら先着を残す：承認 → 却下の順で届く 2 つの知らせが入れ替わらない）
  const at = Math.max(now, Date.parse(task.updated_at) + 1);
  let r;
  try {
    r = b.decision === 'approve' ? approveByCard(store, task.task_id, { confirm: b.confirm_code, now: at, expiresAtMs: record.received_at + ttlMs, proof }) : rejectByCard(store, task.task_id, { confirm: b.confirm_code, now: at, ...(cancel ? { from: 'queued' } : {}) });
  } catch (e) { return done({ ok: false, code: String(e?.code ?? 'approval_failed').replace(/[^a-z0-9_]/g, '_').slice(0, 40) }, task); }
  if (!r.ok) return done({ ok: false, code: r.code }, task);
  if (b.decision === 'approve') { try { store.approvalNotice(r.task, {}, at); } catch { /* 知らせは次の回の succeeded で追いつく */ } }
  return done({ ok: true, decision: b.decision, state: r.task.state }, r.task);
}
