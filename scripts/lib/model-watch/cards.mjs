/**
 * 終わるモデルの「切り替えの準備」の承認カード（2026-12-23・docs/model-watch.md）。Task Hub に claude.session.start の承認待ちを 1 件作るだけ。
 * 押すと Mac の Claude Code が準備を始める（本番は替わらない）。押さなければ何も起きない（7 日で消える）。
 *
 * 出しすぎない：終了の 90 日前から。同じモデルの承認待ちは 1 件だけ。一度承認された物は出し直さない。
 * 押されずに消えた・却下された時は、30 日ごと（残り 30 日からは 7 日ごと）に 1 回だけ出し直す。終了の 4 週間後からは出さない。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { submitInternal } from '../task-hub/intake.mjs';
import { createPolicy, loadLocalConfig } from '../task-hub/policy.mjs';
import { openStore } from '../task-hub/store.mjs';
import { daysLeft } from './evaluate.mjs';
import { switchProposal } from './switch-proposal.mjs';

const FROM_DAYS = 90;
const UNTIL_DAYS = -28;
const GIVEN_UP = new Set(['expired', 'rejected', 'blocked']);

/** 出し直しの区切り。その時期でなければ null */
export function cardPeriod(days) {
  if (days > FROM_DAYS || days < UNTIL_DAYS) return null;
  return days > 30 ? `m${Math.ceil(days / 30)}` : `w${Math.ceil(days / 7)}`;
}
const keyBase = (f) => `${switchProposal(f).key.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 110)}:`;

export async function proposeSwitchCards({ dir, now = Date.now(), policy = null }) {
  let config;
  try { config = loadLocalConfig(path.join(dir, 'config.json')); } catch { return { code: 'bad_config' }; }
  const card = config.models?.card;
  if (!card) return { code: 'disabled' };
  let findings;
  try { findings = JSON.parse(readFileSync(path.join(config.models.state, 'model-watch', 'status.json'), 'utf8')).findings; } catch { return { code: 'not_run_yet' }; }
  const store = openStore(dir);
  const pol = policy ?? createPolicy({ config });
  const mine = store.listTasks({ business: card.business }).filter((t) => t.source === card.source && t.intent === 'claude.session.start');
  let made = 0;
  for (const f of Array.isArray(findings) ? findings : []) {
    const period = cardPeriod(daysLeft(f.shutdown_date, now));
    if (!period) continue;
    const base = keyBase(f);
    const before = mine.filter((t) => t.idempotency_key.startsWith(base));
    if (before.some((t) => !GIVEN_UP.has(t.state)) || before.some((t) => t.idempotency_key === base + period)) continue;
    const name = `model ${String(f.model).replace(/[^A-Za-z0-9._-]/g, '-')}`.slice(0, 60);
    const r = await submitInternal({ source: card.source, business: card.business, intent: 'claude.session.start', params: { name, prompt: switchProposal(f).prompt }, idempotency_key: base + period }, { store, policy: pol, now });
    // 承認待ちにならない時は設定の誤り。無人で始まる形にはならない（台帳の class は human_required より緩まない）
    if (!r.ok || r.state !== 'awaiting_approval') return { code: 'card_failed', why: r.code ?? r.state };
    made += 1;
  }
  return { code: made ? 'made' : 'nothing', made };
}
