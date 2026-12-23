/**
 * 実行役の置き場と設定（docs/repair.md §4「置き場」）。場所を替えられるのは関数の引数（試験）だけで、環境変数や stdin からは替えられない。
 * etc は root 所有で他人が書けないことを、secrets は自分だけが読めることを、使う直前に毎回確かめる。
 */
import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDir, ensureDir, fail, isPlain, readGuarded, sha256hex } from './util.mjs';

export function resolveDeps(over = {}) {
  return {
    etcDir: '/usr/local/libexec/e-nexus-fixer/etc',
    homeDir: '/var/e-nexus-fixer',
    ownerUid: 0,
    selfUid: process.getuid(),
    sshPath: '/usr/bin/ssh',
    kitDir: fileURLToPath(new URL('../../../kit/', import.meta.url)),
    catalogPath: fileURLToPath(new URL('../../../policies/task-hub/intents.json', import.meta.url)),
    manifestPath: fileURLToPath(new URL('../../../../MANIFEST.sha256', import.meta.url)),
    childCommand: [process.execPath, fileURLToPath(new URL('../../fixer-op.mjs', import.meta.url)), '--child'],
    fetchImpl: globalThis.fetch,
    now: Date.now,
    waitMs: 45_000,
    pollMs: 5_000,
    pollMaxMs: 10 * 60_000,
    sshTimeoutMs: 90_000,
    /** 承認を使う前の確かめ全部の期限。Task Hub は 50 秒で諦めるので、その後に動き出さないようにする */
    checkMs: 30_000,
    stdinTimeoutMs: 10_000,
    ...over,
  };
}

const etcRead = (deps, name) => {
  const opt = { uid: deps.ownerUid, forbid: 0o022, missing: 'config_missing', unsafe: 'config_unsafe' };
  checkDir(deps.etcDir, opt);
  return readGuarded(join(deps.etcDir, name), opt);
};
function etcJson(deps, name) {
  const text = etcRead(deps, name);
  let v;
  try { v = JSON.parse(text); } catch { fail('config_invalid'); }
  if (!isPlain(v) || v.v !== 1) fail('config_invalid');
  return v;
}

const strings = (v, re) => Array.isArray(v) && v.length > 0 && v.length <= 50 && v.every((s) => typeof s === 'string' && re.test(s));

export function loadPolicy(deps) {
  const p = etcJson(deps, 'policy.json');
  const id = /^[a-z0-9][a-z0-9-]{1,47}$/;
  if (!strings(p.sources, id) || !strings(p.channels, id) || !strings(p.businesses, id)) fail('config_invalid');
  return p;
}

export function loadPublicKey(deps) {
  let key;
  try { key = createPublicKey(etcRead(deps, 'approval-public.pem')); } catch (e) { fail(e.code === 'config_missing' || e.code === 'config_unsafe' ? e.code : 'config_invalid'); }
  if (key.asymmetricKeyType !== 'ed25519') fail('config_invalid');
  return key;
}

export function secretPath(deps, name) { return join(deps.homeDir, 'secrets', name); }
export function readSecret(deps, name, missing) {
  const opt = { uid: deps.selfUid, forbid: 0o077, missing, unsafe: 'secret_unsafe', max: 16 * 1024 };
  checkDir(join(deps.homeDir, 'secrets'), opt);
  return readGuarded(secretPath(deps, name), opt);
}

export const SECRET_FILES = Object.freeze({ sshKey: 'id_ed25519', relay: 'relay-key', accessId: 'cf-access-client-id', accessSecret: 'cf-access-client-secret' });

/** ssh が自分で読む file も、渡す前に同じ検査をする */
export function loadVps(deps) {
  let c;
  try { c = etcJson(deps, 'vps.json'); } catch (e) { fail(e.code === 'config_missing' ? 'vps_not_configured' : e.code); }
  if (typeof c.host !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/.test(c.host)) fail('config_invalid');
  if (typeof c.user !== 'string' || !/^[a-z_][a-z0-9_-]{0,31}$/.test(c.user)) fail('config_invalid');
  if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) fail('config_invalid');
  try { etcRead(deps, 'known_hosts'); } catch (e) { fail(e.code === 'config_missing' ? 'vps_not_configured' : e.code); }
  readSecret(deps, SECRET_FILES.sshKey, 'vps_not_configured');
  return { host: c.host, user: c.user, port: c.port, key: secretPath(deps, SECRET_FILES.sshKey), knownHosts: join(deps.etcDir, 'known_hosts') };
}

export function loadPhoneConfig(deps) {
  let c;
  try { c = etcJson(deps, 'phone.json'); } catch (e) { fail(e.code === 'config_missing' ? 'phone_not_configured' : e.code); }
  let url;
  try { url = new URL(c.url); } catch { fail('config_invalid'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) fail('config_invalid');
  if (!strings(c.workflow_names, /^[A-Za-z0-9_-]{1,100}$/)) fail('config_invalid');
  const header = (name) => {
    const v = readSecret(deps, name, 'phone_not_configured').replace(/\r?\n$/, '');
    if (!/^[\x21-\x7e]{8,4096}$/.test(v)) fail('config_invalid');
    return v;
  };
  return {
    url: c.url,
    workflowNames: [...c.workflow_names],
    headers: { 'x-relay-key': header(SECRET_FILES.relay), 'CF-Access-Client-Id': header(SECRET_FILES.accessId), 'CF-Access-Client-Secret': header(SECRET_FILES.accessSecret) },
  };
}

/** 返事と log に混ざってはいけない値（読める物だけ集める） */
export function secretValues(deps) {
  const out = [];
  for (const name of Object.values(SECRET_FILES)) {
    try {
      const text = readFileSync(secretPath(deps, name), 'utf8');
      for (const line of text.split(/\r?\n/)) if (line.length >= 8 && !line.startsWith('-----')) out.push(line);
    } catch { /* 無い物は混ざらない */ }
  }
  return out;
}

export function fixerVersion(deps) {
  try { return sha256hex(readFileSync(deps.manifestPath)); } catch { return 'unknown'; }
}

export function prepareHome(deps) {
  checkDir(deps.homeDir, { uid: deps.selfUid, forbid: 0o077, missing: 'home_missing', unsafe: 'home_unsafe' });
  for (const d of ['plans', 'used', 'snapshots', 'log', 'jobs', 'runs']) ensureDir(join(deps.homeDir, d));
}

/** fix.run の台帳の 1 件。無ければカードを作れないので断る */
export function loadCatalog(deps) {
  let c;
  try { c = JSON.parse(readFileSync(deps.catalogPath, 'utf8')); } catch { fail('catalog_missing'); }
  if (!c?.intents?.['fix.run']) fail('catalog_missing');
  return c;
}
