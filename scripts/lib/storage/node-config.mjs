/**
 * 端末の実機の設定（~/.enexus/node.json・Git の外・2026-12-04）。
 *
 * 共通の規則（policies/storage/*.json）と端末ごとの事実（device_id・役割・作業の置き場・クラウドの接続の形）を分ける。
 * device_id は乱数で作る（ホスト名・ユーザー名を使わない＝public repo・記録へ漏らさない）。DR の machineId（~/.enexus/dr.config.json）とは別物で、読みも書きもしない。
 * PC を替えても共通のコードは同じで、新しい端末で init し直すだけ（旧端末の node.json を写さない＝同じ device_id の 2 台を作らない）。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renameOver } from './session-ledger.mjs';

export const NODE_SCHEMA = 'enexus-node-v1';
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const DEVICE_ID_RE = /^dev-[0-9a-f]{12}$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,47}$/;
const CLOUD_MODES = Object.freeze({
  google_drive: ['stream', 'api-only', 'none', 'unknown'],
  dropbox: ['online-only', 'api-only', 'none', 'unknown'],
});

export function loadPolicy(name, repo = REPO) {
  return JSON.parse(readFileSync(join(repo, 'policies', 'storage', `${name}.json`), 'utf8'));
}

export function defaultConfigPath(env = process.env, home = homedir()) {
  return env.ENEXUS_NODE_CONFIG ? resolve(env.ENEXUS_NODE_CONFIG) : join(home, '.enexus', 'node.json');
}

/** 形を検査する。問題の一覧（空なら ok）。path の中身は見ない（doctor が見る） */
export function validateNodeConfig(cfg, roles) {
  const errs = [];
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return ['not_an_object'];
  if (cfg.schema !== NODE_SCHEMA) errs.push('schema');
  if (!DEVICE_ID_RE.test(cfg.device_id ?? '')) errs.push('device_id');
  if (!roles?.roles || !Object.hasOwn(roles.roles, cfg.role ?? '')) errs.push('role');
  if (cfg.label !== undefined && !LABEL_RE.test(cfg.label)) errs.push('label');
  for (const k of ['state_root', 'scratch_root']) if (typeof cfg[k] !== 'string' || !isAbsolute(cfg[k])) errs.push(k);
  for (const k of ['work_roots', 'protected_roots']) {
    if (!Array.isArray(cfg[k]) || cfg[k].some((p) => typeof p !== 'string' || !isAbsolute(p))) errs.push(k);
  }
  const cloud = cfg.cloud ?? {};
  for (const [svc, modes] of Object.entries(CLOUD_MODES)) {
    const c = cloud[svc];
    if (!c || !modes.includes(c.mode)) errs.push(`cloud.${svc}.mode`);
    else if (c.local_root !== undefined && (typeof c.local_root !== 'string' || !isAbsolute(c.local_root))) errs.push(`cloud.${svc}.local_root`);
  }
  if (cfg.thresholds !== undefined) {
    const t = cfg.thresholds;
    if (!t || !(t.warn_gib > 0) || !(t.block_gib > 0) || t.block_gib > t.warn_gib) errs.push('thresholds');
  }
  if (cfg.replaces !== undefined && cfg.replaces !== null && !DEVICE_ID_RE.test(cfg.replaces)) errs.push('replaces');
  if (cfg.replaces && cfg.replaces === cfg.device_id) errs.push('replaces_self');
  return errs;
}

export function readNodeConfig(file = defaultConfigPath()) {
  if (!existsSync(file)) return { ok: false, code: 'node_config_missing', file };
  let cfg;
  try { cfg = JSON.parse(readFileSync(file, 'utf8')); } catch { return { ok: false, code: 'node_config_unreadable', file }; }
  const errs = validateNodeConfig(cfg, loadPolicy('device-roles'));
  return errs.length ? { ok: false, code: 'node_config_invalid', errors: errs, file } : { ok: true, config: cfg, file };
}

/** 役割の容量の基準（端末の上書き＞役割＞既定）。上書きは緩める方向にも使えるが、doctor が WARN を出す */
export function thresholdsFor(cfg, policy = loadPolicy('storage-policy')) {
  const base = policy.thresholds[cfg?.role] ?? policy.thresholds.default;
  const o = cfg?.thresholds;
  return o ? { ...base, ...o, overridden: true } : { ...base, overridden: false };
}

/** 新しい端末の設定を作る（既にあれば作らない＝device_id を替えない）。返り値は書いた設定 */
export function initNodeConfig({ file = defaultConfigPath(), role, label, scratchRoot, stateRoot, workRoots = [], protectedRoots = [], cloud, replaces = null, now = new Date(), home = homedir(), platform = process.platform, rand = randomBytes } = {}) {
  if (existsSync(file)) throw Object.assign(new Error('node.json already exists (device_id is kept; edit by hand or use set-role)'), { code: 'node_config_exists' });
  const roles = loadPolicy('device-roles');
  if (!Object.hasOwn(roles.roles, role ?? '')) throw Object.assign(new Error(`unknown role: ${role}`), { code: 'role_unknown' });
  if (!roles.roles[role].os.includes(platform)) throw Object.assign(new Error(`role ${role} is not for ${platform}`), { code: 'role_os_mismatch' });
  const cfg = {
    schema: NODE_SCHEMA,
    device_id: `dev-${rand(6).toString('hex')}`,
    role,
    ...(label ? { label } : {}),
    os: platform,
    registered_at: now.toISOString(),
    replaces: replaces ?? null,
    state_root: resolve(stateRoot ?? join(home, '.enexus', 'storage-guard')),
    scratch_root: resolve(scratchRoot ?? join(home, 'enexus-work', 'scratch')),
    work_roots: workRoots.map((p) => resolve(p)),
    protected_roots: protectedRoots.map((p) => resolve(p)),
    cloud: cloud ?? { google_drive: { mode: 'unknown' }, dropbox: { mode: 'unknown' } },
    role_history: [{ role, at: now.toISOString() }],
  };
  const errs = validateNodeConfig(cfg, roles);
  if (errs.length) throw Object.assign(new Error(`invalid node config: ${errs.join(',')}`), { code: 'node_config_invalid' });
  writeJsonAtomic(file, cfg);
  return cfg;
}

/** 役割を替える（履歴を残す）。device_id は替えない */
export function setRole(file, role, now = new Date()) {
  const r = readNodeConfig(file);
  if (!r.ok) throw Object.assign(new Error(r.code), { code: r.code });
  const roles = loadPolicy('device-roles');
  if (!Object.hasOwn(roles.roles, role)) throw Object.assign(new Error(`unknown role: ${role}`), { code: 'role_unknown' });
  if (!roles.roles[role].os.includes(r.config.os)) throw Object.assign(new Error(`role ${role} is not for ${r.config.os}`), { code: 'role_os_mismatch' });
  const next = { ...r.config, role, role_history: [...(r.config.role_history ?? []), { role, at: now.toISOString() }] };
  writeJsonAtomic(file, next);
  return next;
}

/** 退役の印（何も止めない・消さない）。2 回目は前の時刻のまま */
export function markRetired(file, now = new Date()) {
  const r = readNodeConfig(file);
  if (!r.ok) throw Object.assign(new Error(r.code), { code: r.code });
  if (r.config.retired_at) return r.config;
  const next = { ...r.config, retired_at: now.toISOString() };
  writeJsonAtomic(file, next);
  return next;
}

export function writeJsonAtomic(file, obj, mode = 0o600) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode });
  renameOver(tmp, file); // Windows の一時的な EPERM／EBUSY は数回やり直す
}
