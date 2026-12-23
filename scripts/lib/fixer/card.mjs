/**
 * 承認の確認カードを、Task Hub と同じ関数・実行役に固定した台帳で作り直す（docs/repair.md §5-5）。
 */
import { approvalCard, cardTooLong } from '../task-hub/approval-card.mjs';
import { confirmCodeOf } from '../task-hub/approval.mjs';
import { contentDigest } from '../task-hub/envelope.mjs';
import { sha256hex } from './util.mjs';

const asTask = (t) => ({ ...t, class: 'human_required', content_digest: contentDigest(t) });

export const cardFits = (task, catalog) => !cardTooLong(asTask(task), catalog);
export function buildCard(task, catalog) {
  const full = asTask(task);
  const text = approvalCard(full, catalog);
  return { text, sha256: sha256hex(text), confirm: confirmCodeOf(full) };
}
