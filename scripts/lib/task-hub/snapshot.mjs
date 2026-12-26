/**
 * 状態の写し（snapshot・2026-12-04・docs/claude-duet.md §8）：Duet・Claude のチャットが「Mac の状態は？」を 1 回の呼び出しで読めるように、
 * Mac が 5 分ごとの回で、依頼元（vps-intake の source）× business ごとに「その依頼元がその business で無人で出せる読み取りの intent の結果」を作り、
 * 既存の結果の板（VPS の /status・channel の鍵の HMAC）へ予約の task_ref `snapshot.<business>` で置く。
 *
 * 権限：中身は既存の handler（status.query・task.status）をその依頼元・その business の task として呼んだ結果だけ。
 *   policy.classify（台帳・config・business_intents・Gateway）が auto と言った intent だけを入れる＝依頼で取れる範囲を超えない（広げない）。
 *   他の依頼元の task は task.status の handler が除く（source で絞る）。他の business は作らない。
 * 鮮度：built_at（作った時刻）・runtime の generated_at（監視の brief を作った時刻）・cycle の時刻を入れ、リアルタイムではないと本文に書く。
 * 休眠：config.snapshot.enabled が true の時だけ（既定は作らない＝Human の承認で有効にする）。
 * MT5（mt5・2026-12-26 Human の発注）：config.snapshot.mt5 がある時だけ、その中の business にだけ、保存ずみの監視の状態を短い日本語で（mt5-view.mjs・読むだけ・口座／残高／金額は入れない）。
 * 進捗（progress）：config.snapshot.progress がある時だけ、Vault の clone の origin/master の commit の件名・日時（記録済みの進捗）。実行中の session の状態ではない。
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { HANDLERS } from './handlers.mjs';
import { freshness as vaultFreshness } from '../vault/reader.mjs';
import { approvalNotice } from './approval-card.mjs';
import { MAX_BODY_BYTES } from './wire.mjs';
import { inboxView } from '../inbox/dropbox-inbox.mjs';
import { backupsView } from '../t7/backup-view.mjs';
import { modelsView } from '../model-watch/view.mjs';
import { writersView } from './writer-ledger.mjs';
import { mt5View, shortenMt5 } from './mt5-view.mjs';

export const SNAPSHOT_REF_PREFIX = 'snapshot.';
export const snapshotRef = (business) => `${SNAPSHOT_REF_PREFIX}${business}`;
const BODY_LIMIT = MAX_BODY_BYTES - 512; // 署名・封の余白
const SUBJECT_MAX = 120;
const PROGRESS_ITEMS = 5;
/**
 * 外（VPS・Duet・Anthropic）へ出さない件名（2026-12-04）。件名の頭の絞り込み（subject_prefixes・paths）の後の二重の守り：
 * 当たった commit は件名ごと出さず、project の withheld に件数だけ。対象：Trading Lab・LRP・口座／証券／取引の語・IP・mail・鍵らしい文字列・
 * Secret の語・local のホスト名。誤って落とすのは安全側（件数で分かる）。語を足す時は試験（tests/claude-duet-snapshot-20261204.test.mjs）も
 */
export const SUBJECT_DENY = [
  /trading|\blrp|lrp-\d|ai-trading|parallels|\bmt-?[45]\b|metatrader|broker|トレーディング|トレード|自動売買|口座|証券|実資金|約定|建玉/i,
  /\b[0-9a-f]{1,4}(?::[0-9a-f]{0,4}){2,7}\b/i, // IPv6（fe80::1 等。時刻 12:34 は 2 つ目の : が無いので当たらない）
  /\b\d{1,3}(?:\.\d{1,3}){3}\b/, // IPv4
  /\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/i, // MAC
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/, // mail
  /\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abps]|AKIA)[-_]?[A-Za-z0-9_-]{12,}/, // 鍵の形（sk-ant-… を含む）
  /\b[0-9a-f]{32,}\b/i, // 長い hex（鍵・token のおそれ）
  /password|passwd|secret|api[_ -]?key|token=|パスワード|秘密鍵/i,
  /\b[\w-]+\.(?:local|lan|home|internal|ts\.net)\b/i, // 手元・tailnet のホスト名
];
/** 全角（ＬＲＰ・ｔｒａｄｉｎｇ）は NFKC で揃え、幅の無い文字・向きの制御の文字を除いてから比べる（監査 2026-12-04 M2）。人の名前は正規表現では捕まえられない＝件名の頭で絞る project の選び方で守る */
const ZW = new RegExp('[' + String.fromCharCode(0x200b) + '-' + String.fromCharCode(0x200f) + String.fromCharCode(0x2060) + String.fromCharCode(0xfeff) + String.fromCharCode(0x202a) + '-' + String.fromCharCode(0x202e) + String.fromCharCode(0x00ad) + ']', 'g');
export const subjectWithheld = (subject) => { const s = String(subject).normalize('NFKC').replace(ZW, ''); return SUBJECT_DENY.some((re) => re.test(s)); };
const NOTE = 'Saved snapshot made by the private machine every ~5 minutes; NOT real-time. Always tell the user built_at and runtime.generated_at (and their age) and do not present this as the current live state. Progress (if present) is the recorded history (commits), not what a session is doing right now.';

const iso = (ms) => new Date(ms).toISOString();
const ageMin = (fromIso, now) => {
  const t = Date.parse(fromIso ?? '');
  return Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 60_000)) : null;
};

async function autoFor(policy, source, business, intent, params) {
  const s = policy.config.sources[source];
  if (!s) return false;
  const r = await policy.classify({ source, channel: s.channels[0], envelope: { business, intent, params } });
  return r.ok && !r.invalid && r.class === 'auto';
}

/** その依頼元×business で出せる intent（依頼元の intents ∩ business_intents）と Mac での扱い・呼び方（台帳の usage） */
export function capabilitiesFor(policy, source, business) {
  const s = policy.config.sources[source];
  const list = s?.business_intents?.[business] ?? s?.intents ?? [];
  const out = [];
  for (const intent of list) {
    const r = policy.reach({ source, business, intent });
    if (!r.ok || r.class === 'forbidden' || policy.entry(intent)?.hub_only) continue; // hub_only は依頼元が出せない
    const runs = r.class === 'auto' ? 'automatically' : r.class === 'ai_check' ? 'automatically_if_checks_pass' : 'after_human_approval';
    out.push({ intent, runs, ...(policy.entry(intent)?.usage ? { usage: policy.entry(intent).usage } : {}) });
  }
  return out;
}

function runHandler(intent, { source, business, params, store, config, now }) {
  const task = { task_id: null, idempotency_key: null, source, business, intent, params };
  return HANDLERS[intent].run({ task, store, config, now }).result;
}

/**
 * 記録済みの進捗（Vault の clone の origin/master・読むだけ）。projects：[{ id, label, paths?:[..], subject_prefixes?:[..] }]
 * 返すのは件名（120 字まで）・日時・短い hash だけ。本文・差分・file の中身は読まない
 */
export function progressFromVault({ vaultDir, projects, run = spawnSync, now, fetchMinutes = null, attemptFile = null }) {
  const git = (args, timeout = 15_000) => run('git', ['-C', vaultDir, '-c', 'core.quotepath=off', ...args], { encoding: 'utf8', timeout, maxBuffer: 256 * 1024 });
  const fetchedMs = () => { try { return statSync(path.join(vaultDir, '.git', 'FETCH_HEAD')).mtimeMs; } catch { return null; } };
  // 取り込み（fetch）は設定した時だけ・前の fetch から fetchMinutes 以上たった時だけ。追跡の ref を進めるだけで作業の木・branch は触らない（Vault は Mac では読むだけ）
  if (Number.isInteger(fetchMinutes) && fetchMinutes >= 30) {
    // 前の「試み」からも fetchMinutes あける（失敗した fetch を 5 分ごとにやり直さない・監査 2）。時間切れは 20 秒（5 分の回の段の枠に収める）
    let tried = null;
    try { if (attemptFile) tried = statSync(attemptFile).mtimeMs; } catch { /* 初めて */ }
    const last = Math.max(fetchedMs() ?? 0, tried ?? 0);
    if (now - last >= fetchMinutes * 60_000) {
      if (attemptFile) { try { writeFileSync(attemptFile, '', { mode: 0o600 }); utimesSync(attemptFile, new Date(now), new Date(now)); } catch { /* 印が書けなくても読む */ } }
      git(['fetch', '--quiet', '--no-tags', 'origin', 'master'], 20_000);
    }
  }
  const fm = fetchedMs();
  const fetchedAt = fm === null ? null : iso(fm);
  const out = { source: 'vault origin/master commit history (recorded progress only)', vault_fetched_at: fetchedAt, vault_fetched_age_min: ageMin(fetchedAt, now), projects: [] };
  for (const p of projects) {
    const args = ['log', 'origin/master', `-n${PROGRESS_ITEMS}`, '--format=%h%x09%cI%x09%s'];
    // 件名の頭で絞る（ERE で書く＝括弧などは \\ で文字として。BRE だと \\( が group になる）。複数は OR
    if (p.subject_prefixes?.length) args.push('--extended-regexp');
    for (const pre of p.subject_prefixes ?? []) args.push(`--grep=^${pre.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
    if (p.paths?.length) args.push('--', ...p.paths);
    const r = git(args);
    if (r.status !== 0) { out.projects.push({ id: p.id, label: p.label, available: false }); continue; }
    let withheld = 0;
    const items = String(r.stdout).split('\n').filter(Boolean).map((l) => {
      const [hash, at, ...rest] = l.split('\t');
      const full = rest.join('\t');
      if (subjectWithheld(full)) { withheld += 1; return null; } // 切る前の全文で判定（120 字の後ろに在る語も落とす）
      const subject = [...full].slice(0, SUBJECT_MAX).join('');
      return { at, subject, ref: hash };
    }).filter(Boolean);
    out.projects.push({ id: p.id, label: p.label, available: true, last_recorded_at: items[0]?.at ?? null, recent: items, ...(withheld ? { withheld } : {}) });
  }
  return out;
}

/** 本文を上限に収める（順に落とす：tasks の一覧を 3 件 → progress の各 project を 2 件 → progress を外す → tasks を外す）。必ず上限の中に収まる */
function fit(body) {
  const ok = () => Buffer.byteLength(JSON.stringify(body), 'utf8') <= BODY_LIMIT;
  if (ok()) return JSON.stringify(body);
  if (body.capabilities) for (const c of body.capabilities) delete c.usage; // 呼び方の文は result.hint でも返る
  if (ok()) return JSON.stringify(body);
  if (body.mt5) body.mt5 = shortenMt5(body.mt5); // そのまま伝える文は残す
  if (ok()) return JSON.stringify(body);
  if (body.writers) for (const x of body.writers.active) { delete x.scope; delete x.scope_more; delete x.progress; delete x.since; delete x.pc; } // 誰が・どの作業か・古いか・重なりだけ残す（範囲は task.status の view writers で読める）
  if (ok()) return JSON.stringify(body);
  if (body.tasks) for (const k of Object.keys(body.tasks)) if (Array.isArray(body.tasks[k]?.items)) for (const it of body.tasks[k].items) delete it.approval; // 確認カードは usage の次に落とす（get_task_status で読める）
  if (ok()) return JSON.stringify(body);
  if (body.tasks) for (const k of Object.keys(body.tasks)) if (Array.isArray(body.tasks[k]?.items)) { body.tasks[k].items = body.tasks[k].items.slice(0, 3); body.tasks[k].items_truncated = true; }
  if (ok()) return JSON.stringify(body);
  if (body.progress?.projects) for (const p of body.progress.projects) if (p.recent) p.recent = p.recent.slice(0, 2);
  if (ok()) return JSON.stringify(body);
  delete body.progress;
  body.truncated = true;
  body.progress_omitted = true; // 何を落としたかを分かるように（監査 2026-12-04）
  if (ok()) return JSON.stringify(body);
  delete body.tasks;
  if (ok()) return JSON.stringify(body);
  for (const k of ['capabilities', 'writers', 'models', 'backups', 'vault', 'inbox', 'mt5', 'runtime']) { delete body[k]; if (ok()) break; } // 最後まで落とせば必ず収まる
  return JSON.stringify(body);
}

const ID = /^[a-z0-9][a-z0-9-]{1,47}$/;
const short = (s, n) => typeof s === 'string' && s.length >= 1 && [...s].length <= n && !/[\u0000-\u001f]/.test(s);
/**
 * config.snapshot の形（2026-12-04 監査）：
 *   { enabled: true, sources: { <source>: [<business>, …] }（必須・明示した組だけ。VPS の鍵の businesses と同じにする）,
 *     progress?: { vault_dir, fetch_minutes?(30〜), projects: [{ id, label, businesses: [..], subject_prefixes?: [..], paths?: [..] }]（10 まで） } }
 * 形が違えば throw（作らない＝cycle の段が snapshot_build_failed で見える）
 */
export function validateSnapshotConfig(sc, config) {
  const bad = (m) => { throw Object.assign(new Error(`snapshot config: ${m}`), { code: 'snapshot_config_invalid' }); };
  if (!sc.sources || typeof sc.sources !== 'object' || Array.isArray(sc.sources)) bad('sources must be { source: [business] }');
  for (const [src, list] of Object.entries(sc.sources)) {
    const s = config.sources[src];
    if (!s) bad(`unknown source ${src}`);
    if (!Array.isArray(list) || !list.length || list.some((b) => typeof b !== 'string' || !s.businesses.includes(b))) bad(`${src}: businesses must be a subset of the source's businesses`);
  }
  const p = sc.progress;
  if (p === undefined) return;
  if (!p || typeof p !== 'object' || typeof p.vault_dir !== 'string' || !path.isAbsolute(p.vault_dir)) bad('progress.vault_dir');
  if (p.fetch_minutes !== undefined && !(Number.isInteger(p.fetch_minutes) && p.fetch_minutes >= 30)) bad('progress.fetch_minutes');
  if (!Array.isArray(p.projects) || p.projects.length > 10) bad('progress.projects (1-10)');
  for (const pr of p.projects) {
    if (!pr || !ID.test(pr.id ?? '') || !short(pr.label, 40)) bad('progress.projects[].id/label');
    if (!Array.isArray(pr.businesses) || !pr.businesses.length || pr.businesses.some((b) => !config.businesses.includes(b))) bad(`progress.projects[${pr.id}].businesses`);
    for (const k of ['subject_prefixes', 'paths']) if (pr[k] !== undefined && (!Array.isArray(pr[k]) || pr[k].length > 8 || pr[k].some((x) => !short(x, 80)))) bad(`progress.projects[${pr.id}].${k}`);
    if (!pr.subject_prefixes?.length && !pr.paths?.length) bad(`progress.projects[${pr.id}] needs subject_prefixes or paths`);
  }
}

/**
 * 写しを作る（送らない）。返り値：[{ source, business, task_ref, body }]。休眠の時は []
 * 作るのは config.snapshot.sources に明示した依頼元×business だけ（VPS の鍵の businesses とのずれで、許されない business の写しを置かない＝2026-12-04 監査 1）
 */
export async function buildSnapshots({ store, config, policy, now = Date.now(), channel = 'vps-intake', progress = progressFromVault, run, attemptFile = null }) {
  const sc = config.snapshot;
  if (!sc || sc.enabled !== true) return [];
  validateSnapshotConfig(sc, config);
  const pairs = Object.entries(sc.sources).filter(([id]) => config.sources[id].channels.includes(channel));
  const cycle = (() => { try { return JSON.parse(readFileSync(store.path('cycle-last.json'), 'utf8').slice(0, 4096)); } catch { return null; } })();
  let prog = null;
  if (sc.progress) {
    try { prog = progress({ vaultDir: sc.progress.vault_dir, projects: sc.progress.projects, now, fetchMinutes: sc.progress.fetch_minutes ?? null, attemptFile, ...(run ? { run } : {}) }); } catch { prog = { available: false, projects: [] }; }
  }
  // Vault の鮮度（config.vault がある時だけ・fetch は reader の fetch_minutes の間隔）。読めなければ載せない
  let vaultFresh = null;
  if (config.vault) {
    try { vaultFresh = vaultFreshness({ dir: config.vault.dir, fetchMinutes: config.vault.fetch_minutes ?? 10, attemptFile: attemptFile ? path.join(path.dirname(attemptFile), 'vault-fetch.attempt') : null, now, allowFetch: Boolean(attemptFile), ...(run ? { run } : {}) }); } catch { vaultFresh = { available: false }; }
  }
  const out = [];
  for (const [source, businesses] of pairs) {
    for (const business of businesses) {
      const body = { kind: 'mac_snapshot', v: 1, business, built_at: iso(now), note: NOTE };
      const ctx = { source, business, store, config, now };
      if (await autoFor(policy, source, business, 'status.query', { detail: true })) {
        try {
          const r = runHandler('status.query', { ...ctx, params: { detail: true } });
          body.runtime = { ...r, generated_age_min: ageMin(r.generated_at, now) };
        } catch (e) { body.runtime = { available: false, reason: String(e.code ?? 'unavailable').slice(0, 40) }; }
      }
      if (await autoFor(policy, source, business, 'task.status', { view: 'recent' })) {
        body.tasks = {};
        for (const [view, limit] of [['recent', 10], ['awaiting_approval', 10], ['failed', 5], ['hermes', 5]]) {
          try { body.tasks[view] = runHandler('task.status', { ...ctx, params: { view, limit } }); } catch { body.tasks[view] = { available: false }; }
        }
        // Vault の書き込みの担当（2026-12-23）：記録できる業務（note.record が許された所）だけ
        if (policy.reach({ source, business, intent: 'note.record' }).class === 'ai_check') { try { const w = writersView(store.listTasks({ business }).filter((t) => t.source === source), now, { limit: 5, maxBytes: 2500 }); body.writers = { total: w.total, active: w.active, ...(w.truncated ? { truncated: true } : {}) }; } catch { /* 無くても写しは返す */ } }
        // 承認待ちの一覧にも確認カード（2026-12-18）：先頭の 3 件・合計 5000 byte までに入る物だけ（本文の上限に収める。それでも収まらなければ fit() が capabilities の usage の次にカードを全部落とす）。get_task_status の result.approval と同じ文
        let cardBytes = 0;
        for (const it of (body.tasks.awaiting_approval?.items ?? []).slice(0, 3)) {
          try {
            const t = store.findByKey(source, it.task_ref);
            const a = t && t.business === business ? approvalNotice(t, policy.catalog) : null;
            if (a && cardBytes + Buffer.byteLength(JSON.stringify(a), 'utf8') <= 5000) { it.approval = a; cardBytes += Buffer.byteLength(JSON.stringify(a), 'utf8'); } // 入る物だけ（本文の上限 16 KiB を守る）。足りなければ get_task_status の result.approval を使う
          } catch { /* 無くても一覧は返す */ }
        }
      }
      if (!body.runtime && !body.tasks) continue; // 読める物が無い依頼元・business は置かない
      // Dropbox の Mac mini受付（2026-12-21）：status.query の詳細に無い業務（e-step）にも、その業務の受付の分を
      if (!body.runtime?.inbox) { const v = inboxView(config, business, now); if (v) body.inbox = v; }
      if (!body.runtime?.backups) { const v = backupsView(config, now); if (v) body.backups = v; } // 控え 2 つの結果（2026-12-23）
      if (!body.runtime?.models) { const v = modelsView(config, now); if (v) body.models = v; } // モデルの終了予定（2026-12-23）
      { const v = mt5View(config, business, now); if (v) body.mt5 = v; } // MT5 の自動売買の状態（2026-12-26・throw しない＝ほかの欄を止めない）
      // 出せる intent と、Mac での扱い（2026-12-07）：auto＝次の回（最大約 5 分）に無人で実行・human_required＝Mac で Human の承認の後。
      // 「全部が提案だけ」と Duet が思い込まない（VPS の説明文は承認の要る物の話）。台帳と config だけで決まる class（policy.reach）
      body.capabilities = capabilitiesFor(policy, source, business);
      if (vaultFresh && body.capabilities.some((c) => c.intent.startsWith('vault.') && c.runs === 'automatically')) body.vault = vaultFresh;
      if (cycle && typeof cycle.at === 'string') body.cycle = { at: cycle.at.slice(0, 40), code: String(cycle.code ?? '').slice(0, 40) };
      // 進捗は project ごとに決めた business にだけ（2026-12-04 監査 2）
      if (prog) {
        const mine = (prog.projects ?? []).filter((p) => sc.progress.projects.find((x) => x.id === p.id)?.businesses.includes(business));
        if (mine.length) body.progress = { ...structuredClone(prog), projects: structuredClone(mine) };
      }
      out.push({ source, business, task_ref: snapshotRef(business), body: fit(body) });
    }
  }
  return out;
}

/**
 * 取り消し（2026-12-04 監査 4）：写しを止める・進捗を外す時に、VPS に残った写しを中身の無い印で上書きする（get_status_snapshot は missing を返す）。
 * config.snapshot.sources に書いた組（無効にしていても）に置く
 */
export function buildRetractions({ config, now = Date.now() }) {
  const sc = config.snapshot;
  if (!sc?.sources || typeof sc.sources !== 'object') return [];
  const out = [];
  for (const [source, businesses] of Object.entries(sc.sources)) {
    if (!config.sources[source] || !Array.isArray(businesses)) continue;
    for (const business of businesses) if (config.sources[source].businesses.includes(business)) out.push({ source, business, task_ref: snapshotRef(business), body: JSON.stringify({ kind: 'mac_snapshot_retracted', v: 1, business, retracted_at: iso(now) }) });
  }
  return out;
}
