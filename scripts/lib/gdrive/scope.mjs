/**
 * Google Drive の読み取りの範囲（2026-12-12・Human 決定）。Dropbox の read_all と同じ方式・同じ判定の関数（../dropbox/scope.mjs の hiddenFor・visibleFor・queryHiddenFor）を使う。
 *
 *   "gdrive": { "businesses": { "<business>": {
 *       "deny_roots":      ["/<My Drive の root からの path>", …],  除外：誰にも返さない
 *       "deny_names":      ["<名前の部品>", …],                     除外（コードの秘密・鍵の名前の下限に足す）
 *       "sensitive_roots": ["/<path>", …],                          機微：owner_sources の依頼元にだけ返す
 *       "sensitive_names": ["<名前の部品>", …],                     機微（コードの人事・労務の語の下限に足す）
 *       "owner_sources":   ["human-cli", "duet-commander"]          省略時は human-cli だけ
 *       "artifacts":       true                                        成果物の保存を使う（省略時 false・docs/gdrive-artifacts.md）
 *       "copy_sensitive":  false                                       機微の原本を作業コピーに写すか（省略時 false）
 *   } } }
 *
 * read_all は常に true（Drive は全体を読む方式だけ）。read_roots は無い＝owner でない依頼元（Grok など）には何も返さない（visibleFor が false）。
 * business が無い＝その business の Drive は閉じている（gdrive_business_not_enabled）。path は My Drive の root からの名前の並び（Drive の id ではない）。
 */
import { DEFAULT_OWNER_SOURCES, foldedNames, normPath, ScopeError } from '../dropbox/scope.mjs';

const BUSINESS_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const KEYS = new Set(['deny_roots', 'deny_names', 'sensitive_roots', 'sensitive_names', 'owner_sources', 'artifacts', 'copy_sensitive']);
const bad = () => new ScopeError('gdrive_config_invalid');

export function loadDriveScopes(cfg) {
  const out = new Map();
  if (cfg === undefined || cfg === null) return out;
  if (typeof cfg !== 'object' || typeof cfg.businesses !== 'object' || cfg.businesses === null) throw bad();
  for (const [b, s] of Object.entries(cfg.businesses)) {
    if (!BUSINESS_RE.test(b) || typeof s !== 'object' || s === null || Array.isArray(s) || Object.keys(s).some((k) => !KEYS.has(k))) throw bad();
    const list = (k) => {
      const v = s[k] ?? [];
      if (!Array.isArray(v) || v.length > 50) throw bad();
      return Object.freeze(v.map((x) => { const n = normPath(x); if (!n) throw bad(); return n; }));
    };
    const names = (k) => { try { return foldedNames(s[k] ?? []); } catch { throw bad(); } };
    if ((s.artifacts !== undefined && typeof s.artifacts !== 'boolean') || (s.copy_sensitive !== undefined && typeof s.copy_sensitive !== 'boolean')) throw bad();
    let owners = DEFAULT_OWNER_SOURCES;
    if (s.owner_sources !== undefined) {
      const o = s.owner_sources;
      if (!Array.isArray(o) || o.length === 0 || o.length > 10 || o.some((x) => typeof x !== 'string' || !BUSINESS_RE.test(x)) || new Set(o).size !== o.length) throw bad();
      owners = Object.freeze([...o]);
    }
    out.set(b, Object.freeze({
      business: b,
      read_all: true,
      read_roots: Object.freeze([]),
      estimate_roots: Object.freeze([]),
      schedule_files: Object.freeze([]),
      deny_roots: list('deny_roots'),
      deny_names: names('deny_names'),
      sensitive_roots: list('sensitive_roots'),
      sensitive_names: names('sensitive_names'),
      owner_sources: owners,
      artifacts: s.artifacts === true, // 成果物の保存（gdrive.work.copy・artifact.*）をこの business で使うか（2026-12-12）
      copy_sensitive: s.copy_sensitive === true, // 機微の原本を作業コピーに写してよいか（既定 false・Human が決める）
    }));
  }
  return out;
}

export function driveScopeOf(scopes, business) {
  const s = scopes.get(business);
  if (!s) throw new ScopeError('gdrive_business_not_enabled');
  return s;
}
