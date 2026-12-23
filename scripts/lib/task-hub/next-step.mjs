/**
 * 失敗した依頼の「次にやること」（2026-11-24・MA-24）。EN司令塔（LLM の Bot）が「失敗の原因と対応は？」に答えられるように、
 * task.status が返す code ごとに決まった文を添える。
 *
 * - 返すのは**この表の決まった文だけ**（依頼の中身・Mac の log・他の依頼元の情報は混ざらない＝外へ出す範囲を広げない）
 * - who：直すのは誰か（requester＝依頼元が params を直せば通る／human＝Mac の Human の判断か設定が要る／wait＝一時的な失敗）
 * - retry：出し直してよいか（new_key＝新しい idempotency_key で 1 回／later＝時間をおいて 1 回／no＝出し直さない）
 * - 自動の再実行はしない（Bot が出し直すかを決める。Human の承認の境は変えない）
 * 表に無い code は「Mac で確かめる・出し直さない」（止まる側）
 */

const STEP = (who, retry, text) => Object.freeze({ who, retry, text });

const TABLE = Object.freeze([
  [/^params_/, STEP('requester', 'new_key', 'params の形の誤り。result.hint があればその形に直して、新しい idempotency_key で 1 回だけ出し直す')],
  [/^(?:replay|idempotency_conflict)$/, STEP('requester', 'new_key', '同じ idempotency_key がもう使われていた。新しい key で出し直す')],
  [/^dropbox_id_invalid$/, STEP('requester', 'new_key', 'file の ID の形の誤り（id: で始まる Dropbox の ID）。正しい ID で、新しい key で出し直す')],
  [/^dropbox_path_(?:not_found|ambiguous|invalid)$/, STEP('requester', 'new_key', 'path が見つからないか 1 つに決まらない。dropbox.list で上の階層の名前を確かめてから、新しい key で出し直す')],
  [/^(?:forbidden_intent|intent_not_allowed|business_not_allowed|channel_not_allowed|unknown_source)$/, STEP('human', 'no', 'この依頼元には許されていない依頼。使えるようにするには Human の承認が要る（出し直さない）')],
  [/^dropbox_(?:id_not_readable|path_not_allowed|read_only|pdf_local_only|business_not_enabled|config_denied_name|output_kind)$/, STEP('human', 'no', '許可の範囲の外（読ませない場所・書かない設定・Mac だけの処理）。広げるには Human の承認が要る（出し直さない）')],
  // Google Drive（2026-12-12）
  [/^gdrive_(?:path_not_found|not_found|path_ambiguous|path_invalid|not_a_folder|read_not_a_file|artifact_not_found|draft_not_found|draft_type_invalid|title_invalid|format_invalid|artifact_content_invalid|id_invalid)$/, STEP('requester', 'new_key', 'path・id・本文の指定の誤り。gdrive.list・gdrive.search（成果物は gdrive.artifact.link）で確かめてから、新しい key で出し直す')],
  [/^gdrive_artifact_remote_image$/, STEP('requester', 'new_key', '本文に外の画像の参照（![](https://…)・<img・src=）がある。外の画像を除いて、新しい key で出し直す')],
  [/^gdrive_(?:draft_too_large|read_too_large|too_large)$/, STEP('requester', 'new_key', '大きすぎる。分けて（下書きは 512 KiB まで・file は 16 MiB まで）新しい key で出し直す')],
  [/^gdrive_(?:path_not_allowed|business_not_enabled|artifacts_not_enabled|copy_sensitive_not_allowed|artifact_area_shared|drafts_not_configured|draft_not_allowed|copy_type_not_supported|read_type_not_supported)$/, STEP('human', 'no', '許可の範囲の外か、Mac の設定で使えない（除外・機微・成果物の保存が無効・成果物の folder が共有されている など）。広げるには Human の判断が要る（出し直さない）')],
  [/^gdrive_(?:auth|scope_too_broad|scope_missing|not_configured|write_not_configured|forbidden|config_invalid|storage_full)$/, STEP('human', 'no', 'Google Drive の資格情報・設定・容量の問題（ログインの期限切れなら Mac で node scripts/gdrive-auth.mjs をやり直す・容量切れは Drive の整理）。出し直しても同じ')],
  [/^gdrive_(?:timeout|network|unavailable|rate_limited|export_invalid)$/, STEP('wait', 'later', '一時的な失敗（時間切れ・回線・混雑）。数分おいて新しい key で 1 回だけ出し直す')],
  [/^rejected_by_human$/, STEP('human', 'no', 'Mac で Human が却下した。同じ依頼は出し直さず、理由を Human に聞く')],
  [/^dismissed_by_human$/, STEP('human', 'no', '止まった依頼を Human が確認して閉じた。必要なら Human に確かめてから新しい key で出す')],
  [/^awaiting_approval$/, STEP('human', 'no', 'Mac で Human の承認を待っている。承認されるまで実行しない。出し直さず、後で get_task_status で状態を見る')],
  [/^(?:awaiting_expired|approval_timeout|expired)$/, STEP('human', 'new_key', '承認の期限が切れた（7 日）。まだ必要なら新しい idempotency_key で出し直し、Mac での承認を Human に頼む')],
  // 決まった直し（2026-12-23・docs/repair.md）
  [/^fixer_not_installed$/, STEP('human', 'no', 'Mac mini に実行役（直す道具）がまだ入っていない。Human が準備のスクリプトを Mac mini で 1 回動かすまで、調べも直しもできない')],
  [/^fixer_outdated$/, STEP('human', 'no', '実行役の版が Task Hub と違う（カードの文が合わない）。Human が実行役を入れ直す。承認のカードは作っていない')],
  [/^approval_window_closed$/, STEP('requester', 'new_key', '承認待ちの期限（24 時間）が切れた。まだ必要なら fix.prepare を新しい key で出し直す')],
  [/^(?:state_changed|already_ok|busy|check_timeout|rate_limited|low_disk|approval_too_old|approval_expired|plan_expired|plan_not_found)$/, STEP('requester', 'later', '実行役が実行を断った（何も変えていない）。fix.check で今の状態を確かめ、まだ必要なら fix.prepare を新しい key で出し直して、新しいカードで承認してもらう')],
  [/^bind_address_missing$/, STEP('human', 'no', 'サーバーのネットワーク（Tailscale）の番号がまだ付いていないので、n8n を起動し直しても直らない（何も変えていない）。数分おいて fix.check。続くなら Claude Code と見る')],
  [/^start_failed$/, STEP('human', 'no', 'n8n を起動できず、今は止まっている（電話の受付も止まっている）。直ったと言わないこと。自動でも起こし直しを試みるので、数分おいて fix.check。続くなら Claude Code と見る')],
  [/^fix_(?:failed|result_unknown)$/, STEP('human', 'no', '直しが失敗したか、結果を確かめられていない。直ったと言わないこと。fix.check {"what":"last"} で結果を見て、直し ID（result.hint）と比べる。ID が違えば、この承認の直しは動いていない。同じ承認ではやり直さない')],
  [/^(?:fixer_timeout|fixer_reply_invalid|say_not_stable|kit_[a-z_]+|card_approval_disabled|fix_needs_card_source|approval_not_signed)$/, STEP('human', 'no', 'Mac の直しの道の設定か実行役の問題。出し直しても同じ。Human か Claude Code が Mac で確かめる')],
  [/^dropbox_suspended$/, STEP('wait', 'later', 'Dropbox の読みを失敗が続いたため 15 分止めている。15 分後に新しい key で 1 回だけ出し直す')],
  [/^(?:timeout|dropbox_timeout|dropbox_network|dropbox_unavailable|dropbox_rate_limited|lock_conflict|aborted)$/, STEP('wait', 'later', '一時的な失敗（時間切れ・回線・混雑）。数分おいて新しい key で 1 回だけ出し直す。続く時は status.query {detail:true} で Mac の状態を見る')],
  [/^(?:dropbox_auth|dropbox_forbidden|dropbox_not_configured|dropbox_config_invalid|dropbox_pdf_not_configured|schedule_not_configured|brief_not_configured|hermes_inbox_not_connected|hermes_inbox_unsafe)$/, STEP('human', 'no', 'Mac の設定か資格情報の問題。出し直しても同じ。Human が Mac で確かめる（原因の調べは Claude Code）')],
]);
const DEFAULT_STEP = STEP('human', 'no', 'Mac の側の失敗。自動では出し直さない。Human か Claude Code が Mac で確かめる');

const CODE_RE = /^[a-z0-9_]{1,48}$/;

/** code（無ければ state）から決まった文。形の合わない code も既定の文（code の文字は返さない） */
export function nextStepOf(code, state) {
  const k = typeof code === 'string' && CODE_RE.test(code) ? code : (typeof state === 'string' && CODE_RE.test(state) ? state : '');
  for (const [re, step] of TABLE) if (re.test(k)) return step;
  return DEFAULT_STEP;
}

/** 一覧の項目（code・state を持つ）から、code ごとに 1 つの表（同じ文を何度も返さない）。key は項目の code か state */
export function nextStepsFor(items) {
  const out = {};
  for (const it of items) {
    const k = it.code ?? it.state;
    if (typeof k !== 'string' || !CODE_RE.test(k) || Object.hasOwn(out, k)) continue;
    out[k] = nextStepOf(it.code, it.state);
  }
  return out;
}

export const NEXT_STEP_TABLE_FOR_TEST = TABLE;
