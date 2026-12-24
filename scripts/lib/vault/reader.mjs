/**
 * Vault を読むだけの層（2026-12-07・Human 発注「Duet から最新の Vault を読めるようにする」・docs/vault-read.md）。
 *
 * 読む物：Mac の Vault の clone の **origin/master（fetch した追跡の ref）** の git の object だけ（普通の file の blob だけ・symlink／submodule は読まない）。
 *   作業の木・branch・index は読まない・変えない（Mac の clone は読むだけ＝作業の木は古いことがある。作業の木を進めるのは Human の Terminal）。
 * 範囲：config.vault（local・公開 repo に書かない）の areas（path の頭）× business だけ。さらに下限の除外（FLOOR_DENY と Dropbox の名前の下限）は config で外せない。
 * 外へ返す形（内部で読める ≠ 外へ返せる）：IP・mail・MAC・電話・鍵の形・token・長い hex・手元のホスト名・ホームの利用者名は伏せ字。
 *   対象外の話題（Trading Lab・家族と子ども・パスワード等）の行は「省略」、その語の見出しの節は節ごと「省略」、秘密鍵の塊も「省略」。
 * 鮮度：fetch は前の fetch・試みから fetch_minutes 以上あいた時だけ（既定 10 分・15 秒で切る・認証の問い合わせをしない）。
 *   失敗しても前の origin/master で答え、fetch: failed と古さを返す（最新と偽らない）。
 * 時間：1 回の依頼の git の呼び出しは合わせて BUDGET_MS まで（超えたら手前で切って truncated）。
 * 書かない：Vault・Dropbox・どこにも書かない（store に fetch の試みの印を置くだけ）。
 * 家族の話題の例外（2026-12-24・Human 決定）：config.vault.family_files に file 単位で書いた物だけは、家族の語の除外を外して読める・探せる（家族の話題を扱うアプリの開発資料のため）。
 *   外すのは家族の語だけ＝ほかの下限・伏せ字・ほかの話題の省略はそのまま。フォルダは書けない。書いていない家族の file は今までどおり検索も読み取りもできない。
 * 監査（2026-12-07・独立 1 回）の指摘 1〜14 を反映：見出しでの話題の迂回・鍵の形の漏れ・ホスト名・家族の語・長い見出しの一覧で大きすぎ・全角の検索・symlink・
 *   伏せ字の出し過ぎ・grep の途中の失敗・code の塊の中の # 行・省略した行の点数・時間の上限と認証の問い合わせ。
 */
import { spawnSync } from 'node:child_process';
import { statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { nameDenied } from '../dropbox/scope.mjs';

export const REF = 'origin/master';
const EXT_OK = /\.(md|txt)$/i;
const BUDGET_MS = 20_000;
const RESULT_BYTES = 13_500; // 結果全体の目安（wire の 16 KiB から封と JSON の escape の分を残す）
const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes', GCM_INTERACTIVE: 'never' };
/** 家族と子どもの語（下限と話題の両方で使う）。config.vault.family_files に書いた file にだけ、この語の除外を当てない */
const FAMILY = /family|childcare|育児|母子|子育て|家族/i;
/**
 * 下限の除外（config で外せない。家族の語だけは family_files の file に限って当てない）：隠しフォルダ（.git・.obsidian・.claude 等の道具の設定）・Trading Lab 系・家族と子どもの領域・security・鍵の語・会話の書き出し。
 * 語は path のどの部分に在っても当たる（NFKC・小文字で比べる）
 */
export const FLOOR_DENY = Object.freeze([
  /(^|\/)\./,
  /trading|(^|[^a-z])lrp([^a-z]|$)|parallels|metatrader|(^|[^a-z])mt[45]([^a-z0-9]|$)|トレード|トレーディング|自動売買|口座|証券/i,
  FAMILY,
  /security|セキュリティ|secret|credential|password|passwd|鍵|token/i,
  /openai-export|chat-export|export_raw/i,
]);
/** 家族のほかの対象外の話題（family_files の file にも当てる） */
const TOPIC_BASE = /trading|(^|[^a-z])lrp|parallels|metatrader|(^|[^a-z])mt[45]([^a-z0-9]|$)|トレード|トレーディング|自動売買|口座番号|証券口座|実資金|約定|建玉|password|passwd|パスワード|秘密鍵|private key|api[_ -]?key\s*[:=]/i;
/** 対象外の話題（行は省略・見出しなら節ごと省略・検索の語と見出しの指定は拒否・件名は出さない） */
export const TOPIC_DENY = new RegExp(`${TOPIC_BASE.source}|${FAMILY.source}`, 'i');
const OMIT = '［この行は対象外の話題のため省略］';
const OMIT_SUBJECT = '［この件名は対象外の話題のため省略］';
const OMIT_SECTION = '［この節は対象外の話題のため省略］';

/** 乱数らしい長い文字列（token・base64）：32 字以上・数字と大文字と小文字が各 4 以上・区切り（- _）が 2 以下＝普通の長い名前（kebab）は通す */
function randomish(s) {
  const d = (s.match(/\d/g) ?? []).length;
  const u = (s.match(/[A-Z]/g) ?? []).length;
  const l = (s.match(/[a-z]/g) ?? []).length;
  const sep = (s.match(/[-_]/g) ?? []).length;
  return d >= 4 && u >= 4 && l >= 4 && sep <= 2;
}
/** IPv6 らしいか（:: を含むか、a-f の字を含み区切りが 2 つ以上）。時刻 10:30:45:00 は通す */
const ipv6ish = (s) => /::/.test(s) || (/[a-f]/i.test(s) && (s.match(/:/g) ?? []).length >= 2 && s.split(':').every((g) => g.length <= 4));

/** 本文の伏せ字（形で当てる） */
const REDACT = [
  [/\b(?:sk|pk|rk)[-_](?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{12,}/g, '[伏せ字:鍵]'],
  [/\b(?:ghp|gho|ghs|ghu|github_pat|glpat|npm|xox[abps]|xai|tskey(?:-[a-z]+)?)[-_][A-Za-z0-9_-]{12,}/g, '[伏せ字:鍵]'],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{12,}\b/g, '[伏せ字:鍵]'],
  [/\bAIza[A-Za-z0-9_-]{20,}/g, '[伏せ字:鍵]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[伏せ字:token]'],
  [/(\/webhooks?\/)[^\s)>"'`]+/gi, '$1[伏せ字:token]'],
  [/([?&](?:token|key|sig|signature|access_token|code|secret)=)[^&\s)>"'`]+/gi, '$1[伏せ字:token]'],
  [/\b[0-9a-f]{32,}\b/gi, '[伏せ字:hex]'],
  [/(?<![A-Za-z0-9+_-])[A-Za-z0-9+_-]{32,}={0,2}/g, (m) => (randomish(m) ? '[伏せ字:token]' : m)],
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[伏せ字:mail]'],
  [/\b(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}\b/gi, '[伏せ字:MAC]'],
  [/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '[伏せ字:IP]'],
  [/(?<![\w:])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?![\w:])/gi, (m) => (ipv6ish(m) ? '[伏せ字:IP]' : m)],
  [/\b(?:[\w-]+\.)+(?:local|lan|internal|ts\.net)\b/gi, '[伏せ字:host]'],
  [/(\/Users\/)[^/\s"'`)]+/g, '$1[伏せ字:user]'],
  [/(\b[A-Za-z]:[\\/]Users[\\/])[^\\/\s"'`)]+/g, '$1[伏せ字:user]'],
  [/(?<!\d)(?:\+81[- ]?|0)\d{1,4}-\d{1,4}-\d{3,4}(?!\d)/g, '[伏せ字:電話]'],
];

const fold = (s) => String(s).normalize('NFKC').toLowerCase();
const iso = (ms) => new Date(ms).toISOString();
const ageMin = (ms, now) => (ms === null ? null : Math.max(0, Math.round((now - ms) / 60_000)));
const bytes = (x) => Buffer.byteLength(typeof x === 'string' ? x : JSON.stringify(x), 'utf8');

export class VaultError extends Error {
  constructor(code, { expected = true } = {}) { super(code); this.code = code; this.expected = expected; }
}
const vfail = (code, expected = true) => new VaultError(code, { expected });

/** family＝true は family_files の file の中だけ（家族の語を対象外の話題に数えない） */
const topicDenied = (s, family = false) => (family === true ? TOPIC_BASE : TOPIC_DENY).test(fold(s));
/** 検索の語・見出しの指定に使えない語か（話題か下限の語） */
const wordDenied = (s, family = false) => topicDenied(s, family) || FLOOR_DENY.some((re) => !(family === true && re === FAMILY) && re.test(fold(s)));
/** 1 行を外へ出せる形に（伏せ字・対象外の話題の行は省略）。件名・題・検索の一致の行に使う */
export function cleanLine(line, { family = false } = {}) {
  const s = String(line).replace(/\r$/, '');
  if (topicDenied(s, family)) return OMIT;
  let out = s;
  for (const [re, rep] of REDACT) out = out.replace(re, rep);
  return out;
}

/** 見出しの行（code の塊〔``` ~~~〕の中は見出しにしない）：各行の見出しの深さ（見出しでなければ 0） */
export function headingLevels(lines) {
  const out = new Array(lines.length).fill(0);
  let fence = null;
  for (let i = 0; i < lines.length; i += 1) {
    const f = /^\s{0,3}(```|~~~)/.exec(lines[i]);
    if (f) { fence = fence === null ? f[1] : (fence === f[1] ? null : fence); continue; }
    if (fence !== null) continue;
    const m = /^(#{1,6})\s+\S/.exec(lines[i]);
    if (m) out[i] = m[1].length;
  }
  return out;
}

/**
 * 文書全体を外へ出せる形に（行の数は変えない＝行番号はそのまま）：対象外の話題の見出しの節は節ごと省略・秘密鍵の塊は END まで省略・ほかは cleanLine
 */
export function cleanDoc(lines, { family = false } = {}) {
  const lv = headingLevels(lines);
  const out = new Array(lines.length);
  let skipLevel = 0; // 省略中の節の深さ（0＝省略していない）
  let inKey = false;
  for (let i = 0; i < lines.length; i += 1) {
    const l = String(lines[i]).replace(/\r$/, '');
    if (lv[i] && skipLevel && lv[i] <= skipLevel) skipLevel = 0;
    if (lv[i] && !skipLevel && topicDenied(l, family)) { skipLevel = lv[i]; out[i] = OMIT_SECTION; continue; }
    if (skipLevel) { out[i] = OMIT_SECTION; continue; }
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(l)) inKey = true;
    if (inKey) { out[i] = OMIT; if (/-----END [A-Z0-9 ]*PRIVATE KEY-----/.test(l)) inKey = false; continue; }
    out[i] = cleanLine(l, { family });
  }
  return out;
}

/**
 * Vault の直下で読ませてよい「決まりのファイル」（2026-12-23・Duet が Vault の決まりを確かめるため）。この 3 つだけ＝config で増やせない（減らすだけ）。
 * 直下のほかの物（整理の記録・道具・設定）は読ませない
 */
export const ROOT_FILES = Object.freeze(['CLAUDE.md', 'README.md', 'AGENTS.md']);
/** family_files に書ける数の上限（file 単位の例外＝一覧を目で確かめられる数に留める） */
export const FAMILY_FILES_MAX = 10;
const AREA_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
/**
 * config.vault の形（local の config.json・Human が決める）：
 *   { dir: "/abs/Vault の clone", fetch_minutes?: 5〜1440（既定 10）,
 *     areas: { <id>: { prefix: "01_Projects/", label: "…", businesses: ["e-nexus", …] } }（1〜20）,
 *     root_files?: { files: [ROOT_FILES の中から], businesses: [...] }（Vault 直下の決まりのファイル・area の id は root）,
 *     family_files?: { files: ["<area の中の file の path の全体>", …（1〜10）], businesses: [...] }（家族の語の除外を当てない file・Human が中身を確かめて決めた物だけ）,
 *     deny?: ["<path の部品>", …]（下限に足すだけ） }
 */
export function validateVaultConfig(v, businesses) {
  const bad = (m) => { throw Object.assign(new Error(`vault config: ${m}`), { code: 'vault_config_invalid' }); };
  if (!v || typeof v !== 'object' || Array.isArray(v)) bad('object');
  if (typeof v.dir !== 'string' || !path.isAbsolute(v.dir)) bad('dir');
  if (v.fetch_minutes !== undefined && !(Number.isInteger(v.fetch_minutes) && v.fetch_minutes >= 5 && v.fetch_minutes <= 1440)) bad('fetch_minutes');
  if (!v.areas || typeof v.areas !== 'object' || Array.isArray(v.areas)) bad('areas');
  const ids = Object.keys(v.areas);
  if (!ids.length || ids.length > 20) bad('areas (1-20)');
  for (const id of ids) {
    const a = v.areas[id];
    if (!AREA_ID.test(id)) bad(`areas.${id}`);
    if (!a || typeof a.prefix !== 'string' || !a.prefix.endsWith('/') || a.prefix.startsWith('/') || a.prefix.includes('..') || a.prefix.length > 120) bad(`areas.${id}.prefix`);
    if (FLOOR_DENY.some((re) => re.test(fold(a.prefix))) || nameDenied(a.prefix)) bad(`areas.${id}.prefix is denied by the floor`);
    if (typeof a.label !== 'string' || !a.label || a.label.length > 40) bad(`areas.${id}.label`);
    if (!Array.isArray(a.businesses) || !a.businesses.length || a.businesses.some((b) => !businesses.includes(b))) bad(`areas.${id}.businesses`);
  }
  if (Object.hasOwn(v.areas, 'root')) bad('areas.root is reserved');
  if (v.root_files !== undefined) {
    const f = v.root_files;
    if (!f || !Array.isArray(f.files) || !f.files.length || f.files.some((x) => !ROOT_FILES.includes(x))) bad('root_files.files');
    if (!Array.isArray(f.businesses) || !f.businesses.length || f.businesses.some((b) => !businesses.includes(b))) bad('root_files.businesses');
  }
  if (v.family_files !== undefined) {
    const f = v.family_files;
    if (!f || typeof f !== 'object' || !Array.isArray(f.files) || !f.files.length || f.files.length > FAMILY_FILES_MAX) bad('family_files.files (1-10)');
    if (!Array.isArray(f.businesses) || !f.businesses.length || f.businesses.some((b) => !businesses.includes(b))) bad('family_files.businesses');
    f.files.forEach((p, i) => {
      // file の path の全体だけ（フォルダ・* は書けない）。家族のほかの下限に当たる物・area の外・家族の語の無い物（例外が要らない）は拒否
      if (typeof p !== 'string' || !EXT_OK.test(p) || p.startsWith('/') || /[*?\0\\]/.test(p) || p.split('/').some((x) => x === '' || x === '.' || x === '..') || p.length > 300) bad(`family_files.files[${i}]`);
      if (!FAMILY.test(fold(p))) bad(`family_files.files[${i}] needs no exception`);
      if (FLOOR_DENY.some((re) => re !== FAMILY && re.test(fold(p))) || nameDenied(p)) bad(`family_files.files[${i}] is denied by the floor`);
      if (!Object.values(v.areas).some((a) => p.startsWith(a.prefix) && f.businesses.every((b) => a.businesses.includes(b)))) bad(`family_files.files[${i}] is outside the areas`);
    });
  }
  if (v.deny !== undefined && (!Array.isArray(v.deny) || v.deny.length > 50 || v.deny.some((d) => typeof d !== 'string' || !d || d.length > 80))) bad('deny');
  return v;
}

/** その business で読める area の一覧（area を指定した時はそれだけ・無ければ vault_area_not_allowed） */
export function areasFor(v, business, area = null) {
  const all = Object.entries(v.areas).filter(([, a]) => a.businesses.includes(business));
  if (v.root_files?.businesses.includes(business)) for (const f of v.root_files.files) all.push(['root', { prefix: f, exact: true }]);
  if (!all.length) throw vfail('vault_business_not_enabled');
  if (area === null || area === undefined) return all;
  const hit = all.filter(([id]) => id === area);
  if (!hit.length) throw vfail('vault_area_not_allowed');
  return hit;
}

/** その business で家族の語の除外を当てない file（path の全体の一致だけ・無ければ空） */
const NO_FAMILY = Object.freeze(new Set());
export const familyFor = (v, business) => (v.family_files?.businesses.includes(business) ? new Set(v.family_files.files.map((p) => p.normalize('NFC'))) : NO_FAMILY);

/** 除く path か（下限・config の deny・Dropbox の名前の下限）。拡張子・area は見ない。family の file には、下限と config の deny のうち家族の語の物だけを当てない */
const deniedPath = (p, deny = [], family = NO_FAMILY) => {
  const f = fold(p);
  const ok = family.has(p.normalize('NFC'));
  return FLOOR_DENY.some((re) => !(ok && re === FAMILY) && re.test(f)) || deny.some((d) => !(ok && FAMILY.test(fold(d))) && f.includes(fold(d))) || nameDenied(p);
};
/** path が読める範囲か（area の頭・拡張子・下限・config の deny・Dropbox の名前の下限） */
export function pathAllowed(p, areas, deny = [], family = NO_FAMILY) {
  if (typeof p !== 'string' || !p || p.includes('\0')) return false;
  if (!EXT_OK.test(p)) return false;
  if (!areas.some(([, a]) => (a.exact ? p === a.prefix : p.startsWith(a.prefix)))) return false;
  return !deniedPath(p, deny, family);
}

/** git の呼び出し（時間・出力の上限つき・1 回の依頼の合計は deadline まで・認証の問い合わせをしない） */
function makeGit(dir, run, deadline = Infinity) {
  return (args, { timeout = 15_000, max = 8 * 1024 * 1024 } = {}) => {
    const left = Math.min(timeout, deadline - Date.now());
    if (left < 250) return { ok: false, out: '', err: 'budget' };
    const r = run('git', ['-C', dir, '-c', 'core.quotepath=off', ...args], { encoding: 'utf8', timeout: left, maxBuffer: max, env: GIT_ENV });
    return { ok: r.status === 0 && !r.error, out: String(r.stdout ?? ''), err: r.error?.code ?? null, status: r.status };
  };
}

/**
 * 鮮度：必要なら fetch（追跡の ref を進めるだけ）→ origin/master の commit・日時・取得の時刻・作業の木との差。
 * fetch は前の fetch（FETCH_HEAD）・前の試み（attemptFile）から fetch_minutes 以上あいた時だけ
 */
export function freshness({ dir, fetchMinutes = 10, attemptFile = null, run = spawnSync, now = Date.now(), allowFetch = true, deadline = Infinity }) {
  const git = makeGit(dir, run, deadline);
  const fetchedMs = () => { try { return statSync(path.join(dir, '.git', 'FETCH_HEAD')).mtimeMs; } catch { return null; } };
  let fetch = 'skipped';
  if (allowFetch) {
    let tried = null;
    try { if (attemptFile) tried = statSync(attemptFile).mtimeMs; } catch { /* 初めて */ }
    const last = Math.max(fetchedMs() ?? 0, tried ?? 0);
    if (now - last >= fetchMinutes * 60_000) {
      if (attemptFile) { try { writeFileSync(attemptFile, '', { mode: 0o600 }); utimesSync(attemptFile, new Date(now), new Date(now)); } catch { /* 印が書けなくても読む */ } }
      fetch = git(['fetch', '--quiet', '--no-tags', 'origin', 'master'], { timeout: 15_000 }).ok ? 'ok' : 'failed';
    }
  }
  const head = git(['log', '-1', '--format=%h%x09%cI', REF]);
  if (!head.ok || !head.out.trim()) throw vfail('vault_unavailable', false);
  const [commit, commitAt] = head.out.trim().split('\t');
  const fm = fetchedMs();
  const behind = git(['rev-list', '--count', `HEAD..${REF}`]);
  return {
    ref: REF, commit, commit_at: commitAt,
    fetched_at: fm === null ? null : iso(fm), fetched_age_min: ageMin(fm, now), fetch,
    working_tree_behind: behind.ok ? Number(behind.out.trim()) : null,
    note: 'Read from the Vault origin/master as of fetched_at (not the local working tree). Commits pushed after fetched_at, and dev logs not yet ingested into the Vault, are not included. Always tell the user the commit date and fetched_at.',
  };
}

/** 読める file（普通の file の blob〔100644／100755〕だけ・symlink〔120000〕・submodule は外す） */
function listFiles(git, areas, deny, family) {
  const r = git(['ls-tree', '-r', '-z', REF, '--', ...areas.map(([, a]) => a.prefix)]);
  if (!r.ok) throw vfail('vault_unavailable', false);
  const out = [];
  for (const rec of r.out.split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type] = rec.slice(0, tab).split(' ');
    const p = rec.slice(tab + 1);
    if (type === 'blob' && (mode === '100644' || mode === '100755') && pathAllowed(p, areas, deny, family)) out.push(p);
  }
  return out;
}
function lastCommit(git, p) {
  const r = git(['log', '-1', '--format=%h%x09%cI', REF, '--', p], { timeout: 10_000 });
  if (!r.ok || !r.out.trim()) return null;
  const [ref, at] = r.out.trim().split('\t');
  return { ref, at };
}
function showText(git, p) {
  const r = git(['show', `${REF}:${p}`], { max: 4 * 1024 * 1024 });
  if (!r.ok) throw vfail(r.err === 'budget' ? 'vault_timeout' : 'vault_path_not_found');
  return r.out;
}
const titleOf = (clean, p, family = false) => {
  const lv = headingLevels(clean);
  const i = lv.findIndex((x) => x === 1);
  const t = i >= 0 && clean[i] !== OMIT && clean[i] !== OMIT_SECTION ? clean[i].replace(/^#+\s*/, '') : cleanLine(path.posix.basename(p, path.posix.extname(p)), { family });
  return cut(t.trim(), 120);
};
const cut = (s, n) => { const a = [...s]; return a.length > n ? `${a.slice(0, n).join('')}…` : s; };
/** 全角の形（ASCII の印字できる字 → U+FF01〜・空白 → U+3000）。受け口が NFKC に揃えた語で全角の本文を探すため */
const fullwidth = (s) => [...s].map((c) => { const n = c.codePointAt(0); return n === 0x20 ? '　' : n > 0x20 && n < 0x7f ? String.fromCodePoint(n + 0xfee0) : c; }).join('');

/**
 * 検索：file 名（path）・見出し・本文の語（空白で区切った語は全部を含む file だけ・3 語まで・全角の本文にも当たる）。
 * 家族の語を含む検索は family_files の file だけを探す（1 つも当たらなければ今までどおり vault_query_denied＝ほかの家族の記録の有無も分からない）。
 * 並べ方：path の一致 +6・見出しの一致 +3・本文の行 +1（10 まで）→ 同点は path の逆順（日付で始まる名前は新しい順）。省略になる行は数えない
 */
export function searchVault({ v, business, query, area = null, limit = 8, run = spawnSync, now = Date.now(), attemptFile = null }) {
  const areas = areasFor(v, business, area);
  const deny = v.deny ?? [];
  const terms = [...new Set(String(query).normalize('NFKC').trim().split(/\s+/).filter(Boolean))].slice(0, 3);
  if (!terms.length) throw vfail('vault_query_empty');
  const family = familyFor(v, business);
  const familyQuery = terms.some((t) => FAMILY.test(fold(t)));
  if (terms.some((t) => wordDenied(t, family.size > 0))) throw vfail('vault_query_denied');
  const deadline = Date.now() + BUDGET_MS;
  const fresh = freshness({ dir: v.dir, fetchMinutes: v.fetch_minutes ?? 10, attemptFile, run, now, deadline });
  const git = makeGit(v.dir, run, deadline);
  const files = new Set(listFiles(git, areas, deny, family).filter((p) => !familyQuery || family.has(p.normalize('NFC'))));
  const isFamily = (p) => family.has(p.normalize('NFC'));
  const score = new Map();
  const add = (p, n) => score.set(p, (score.get(p) ?? 0) + n);
  for (const p of files) if (terms.every((t) => fold(p).includes(fold(t)))) add(p, 6);
  const args = ['grep', '-z', '-n', '-I', '-i', '-F'];
  for (const pat of new Set(terms.flatMap((t) => [t, fullwidth(t), fullwidth(t.toUpperCase()), fullwidth(t.toLowerCase())]))) args.push('-e', pat);
  args.push(REF, '--', ...areas.map(([, a]) => a.prefix));
  const g = git(args, { timeout: 15_000, max: 16 * 1024 * 1024 });
  // git grep は 0 件の時 1 で終わる（失敗ではない）。時間切れ・出力の上限は partial と返す
  const partial = !g.ok && g.err !== null;
  const hits = new Map();
  for (const rec of g.out.split('\n')) {
    const [loc, ln, ...rest] = rec.split('\0');
    if (!loc || !ln) continue;
    const p = loc.startsWith(`${REF}:`) ? loc.slice(REF.length + 1) : loc;
    if (!files.has(p)) continue;
    const text = rest.join('\0');
    const matched = terms.filter((t) => fold(text).includes(fold(t)));
    if (!matched.length || cleanLine(text, { family: isFamily(p) }) === OMIT) continue;
    const h = hits.get(p) ?? { lines: [], terms: new Set() };
    for (const t of matched) h.terms.add(t);
    h.lines.push({ line: Number(ln), text, heading: /^\s{0,3}#{1,6}\s/.test(text) });
    hits.set(p, h);
  }
  for (const [p, h] of hits) {
    if (h.terms.size !== terms.length) { hits.delete(p); continue; } // 全部の語を含む file だけ
    for (const x of h.lines.slice(0, 10)) add(p, x.heading ? 3 : 1);
  }
  if (familyQuery && !score.size && !partial) throw vfail('vault_query_denied');
  const ranked = [...score.entries()].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]));
  const lim = Math.min(Math.max(1, limit), 20);
  const items = [];
  let total = 0;
  let timedOut = false;
  for (const [p, s] of ranked.slice(0, lim)) {
    if (Date.now() > deadline - 1000) { timedOut = true; break; }
    let clean = [];
    try { clean = cleanDoc(showText(git, p).split('\n'), { family: isFamily(p) }); } catch { /* 読めない file は題を file 名にする */ }
    const list = (hits.get(p)?.lines ?? []).filter((h) => clean[h.line - 1] !== undefined && clean[h.line - 1] !== OMIT && clean[h.line - 1] !== OMIT_SECTION)
      .sort((a, b) => Number(b.heading) - Number(a.heading) || a.line - b.line);
    const matches = list.slice(0, 3).map((h) => ({ line: h.line, text: cut(clean[h.line - 1].trim(), 160) }));
    const item = { path: p, area: areas.find(([, a]) => p.startsWith(a.prefix))[0], title: titleOf(clean, p, isFamily(p)), score: s, matched_lines: list.length, last_commit: lastCommit(git, p), matches };
    total += bytes(item);
    if (total > 11_000) break;
    items.push(item);
  }
  return {
    query: terms.join(' '), areas: [...new Set(areas.map(([id]) => id))], total_files_matched: ranked.length, items,
    truncated: items.length < Math.min(ranked.length, lim), ...(partial || timedOut ? { body_search: 'partial' } : {}), freshness: fresh,
    next: 'To read a document, submit vault.read with {"path":"<path from items>"} (optionally "heading" or "from_line").',
  };
}

/** 見出しの一覧（行番号つき・3,000 bytes まで・省略の節は出さない） */
function outline(clean, lv) {
  const out = [];
  let b = 0;
  for (let i = 0; i < clean.length; i += 1) {
    if (!lv[i] || clean[i] === OMIT || clean[i] === OMIT_SECTION) continue;
    const item = { line: i + 1, level: lv[i], text: cut(clean[i].replace(/^#+\s*/, '').trim(), 60) };
    b += bytes(item) + 1;
    if (b > 3000) { out.push({ truncated: true }); break; }
    out.push(item);
  }
  return out;
}

/**
 * 1 文書の必要な部分を読む：heading（見出しの語を含む最初の見出しの節）か from_line（1 始まり）から。結果全体が RESULT_BYTES に収まるだけ。
 * 見出しの一覧は heading の無い 1 行目からの読みの時だけ。続きは next_from_line で
 */
export function readVault({ v, business, path: p, heading = null, fromLine = 1, maxBytes = 10_000, run = spawnSync, now = Date.now(), attemptFile = null }) {
  const areas = areasFor(v, business);
  const deny = v.deny ?? [];
  if (typeof p !== 'string' || p.startsWith('/') || p.split('/').includes('..')) throw vfail('vault_path_invalid');
  const family = familyFor(v, business);
  const isFamily = [...family].some((f) => fold(f) === fold(p));
  if (heading !== null && wordDenied(heading, isFamily)) throw vfail('vault_query_denied');
  const deadline = Date.now() + BUDGET_MS;
  const fresh = freshness({ dir: v.dir, fetchMinutes: v.fetch_minutes ?? 10, attemptFile, run, now, deadline });
  const git = makeGit(v.dir, run, deadline);
  // Task Hub の受け口は依頼の文字を NFKC に揃える（「（」→「(」・全角の空白→半角）。読める file の中から、揃えた形が同じ 1 つを選ぶ（2 つ以上なら選ばない）
  const files = listFiles(git, areas, deny, family);
  let want = p.normalize('NFC');
  if (!files.includes(want)) {
    const same = files.filter((f) => fold(f) === fold(p));
    if (same.length !== 1) throw vfail(same.length ? 'vault_path_ambiguous' : (pathAllowed(want, areas, deny, family) ? 'vault_path_not_found' : 'vault_path_not_allowed'));
    want = same[0];
  }
  const raw = showText(git, want).split('\n');
  const clean = cleanDoc(raw, { family: isFamily });
  const lv = headingLevels(raw);
  let start = Math.max(1, Math.min(Number.isInteger(fromLine) ? fromLine : 1, raw.length));
  let end = raw.length;
  let section = null;
  if (heading) {
    const h = fold(heading);
    const idx = lv.findIndex((x, i) => x && clean[i] !== OMIT_SECTION && clean[i] !== OMIT && fold(raw[i]).includes(h));
    if (idx < 0) throw vfail('vault_heading_not_found');
    let stop = raw.length;
    for (let i = idx + 1; i < raw.length; i += 1) if (lv[i] && lv[i] <= lv[idx]) { stop = i; break; }
    if (start < idx + 1 || start > stop) start = idx + 1;
    end = stop;
    section = cut(clean[idx].replace(/^#+\s*/, '').trim(), 80);
  }
  const base = {
    path: want, title: titleOf(clean, want, isFamily), last_commit: lastCommit(git, want), ...(section ? { section } : {}),
    total_lines: raw.length, freshness: fresh,
    ...(!heading && start === 1 ? { outline: outline(clean, lv) } : {}),
  };
  const budget = Math.min(maxBytes, RESULT_BYTES - bytes(base) - 400);
  const out = [];
  let b = 0;
  let last = start - 1;
  for (let i = start - 1; i < end; i += 1) {
    const l = clean[i].length > 2000 ? cut(clean[i], 2000) : clean[i];
    const lb = bytes(JSON.stringify(l)) + 1; // JSON の escape の分も数える
    if (b + lb > budget && out.length) break;
    out.push(l);
    b += lb;
    last = i + 1;
  }
  const truncated = last < end;
  return { ...base, start_line: start, end_line: last, truncated, ...(truncated ? { next_from_line: last + 1 } : {}), text: out.join('\n') };
}

/**
 * 最近の更新：origin/master の commit（days 日以内・既定 7）で、読める範囲の file を変えた物。
 * 対象外の話題・伏せ字の要る件名、除く path も変えた commit の件名は出さず件数だけ。
 * その commit が family_files の file を変えていれば、件名を省略してその file の path だけを返す（同じ commit のほかの file は出さない）
 */
export function recentVault({ v, business, area = null, days = 7, limit = 15, run = spawnSync, now = Date.now(), attemptFile = null }) {
  const areas = areasFor(v, business, area);
  const deny = v.deny ?? [];
  const deadline = Date.now() + BUDGET_MS;
  const fresh = freshness({ dir: v.dir, fetchMinutes: v.fetch_minutes ?? 10, attemptFile, run, now, deadline });
  const git = makeGit(v.dir, run, deadline);
  const family = familyFor(v, business);
  const since = iso(now - Math.min(Math.max(1, days), 60) * 86_400_000);
  const r = git(['log', REF, `--since=${since}`, '-n', '300', '-z', '--name-only', '--format=%x01%h%x09%cI%x09%s', '--', ...areas.map(([, a]) => a.prefix)], { timeout: 15_000 });
  if (!r.ok) throw vfail('vault_unavailable', false);
  const items = [];
  let withheld = 0;
  const lim = Math.min(Math.max(1, limit), 30);
  let total = 0;
  for (const chunk of r.out.split('\x01').filter(Boolean)) {
    // -z：書式の行も file 名も NUL で終わる（"<hash>\t<at>\t<件名>\0\n<file>\0<file>\0"）
    const [head, ...rest] = chunk.split('\0');
    const [ref, at, ...subj] = head.split('\t');
    const subject = subj.join('\t');
    const touched = rest.map((s) => s.trim()).filter(Boolean);
    const filesChanged = touched.filter((p) => pathAllowed(p, areas, deny, family));
    if (!filesChanged.length) continue;
    const clean = cleanLine(subject);
    let item = { ref, at, subject: cut(clean, 120), files: filesChanged.slice(0, 5), files_total: filesChanged.length };
    if (clean === OMIT || clean !== subject || touched.some((p) => deniedPath(p, deny, family))) {
      const own = filesChanged.filter((p) => family.has(p.normalize('NFC')));
      if (!own.length) { withheld += 1; continue; }
      item = { ref, at, subject: OMIT_SUBJECT, files: own.slice(0, 5), files_total: own.length };
    }
    total += bytes(item);
    if (total > 11_000 || items.length >= lim) break;
    items.push(item);
  }
  return { days: Math.min(Math.max(1, days), 60), areas: [...new Set(areas.map(([id]) => id))], items, ...(withheld ? { withheld } : {}), freshness: fresh };
}
