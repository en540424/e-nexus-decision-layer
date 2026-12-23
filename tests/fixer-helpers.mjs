/** 実行役の試験の道具：temp の置き場・生成した鍵・偽の ssh・偽の kit と中継。本物の host・鍵・network は使わない */
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { handle } from '../scripts/fixer-op.mjs';
import { resolveDeps } from '../scripts/lib/fixer/env.mjs';
import { approvalCard } from '../scripts/lib/task-hub/approval-card.mjs';
import { contentDigest } from '../scripts/lib/task-hub/envelope.mjs';
import { newNonce, sealApproval } from '../scripts/lib/task-hub/wire.mjs';

export const HARNESS = fileURLToPath(new URL('./fixer-harness.mjs', import.meta.url));
export const SOURCE = 'duet';
export const CHANNEL = 'duet-channel';
export const BUSINESS = 'biz-a';
export const PLANTED = Object.freeze({ relay: 'PLANTED-relay-value-7f3a', accessId: 'PLANTED-access-id-91bc', accessSecret: 'PLANTED-access-secret-55de', sshKey: 'PLANTEDsshKeyMaterialAAAAC3NzaC1' });
const HMAC_KEY = Buffer.alloc(32, 7);

export const STATUS = Object.freeze({
  ok: true, verdict: 'notready', container: { status: 'running', started_at: '2026-12-23T01:05:00Z', restarts: 2 }, reach: { inside: 0, host: 0 },
  bound: true, outside: { openai: true, discord: true, twilio: true }, guard: true, mem_free_mb: 900, disk_free_gb: 20,
});

const FAKE_SSH = `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
const dir = path.dirname(process.argv[1]);
const s = JSON.parse(readFileSync(path.join(dir, 'vps.json'), 'utf8'));
const command = process.argv.at(-1);
appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ args: process.argv.slice(2), command }) + '\\n');
const [verb, action] = command.split(' ');
const say = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
if (s.raw?.[verb] !== undefined) process.stdout.write(s.raw[verb] === 'HUGE' ? 'x'.repeat(200000) : s.raw[verb]);
else if (verb === 'status') say(s.status);
else if (verb === 'plan' && s.planReply) say(s.planReply);
else if (verb === 'plan') setTimeout(() => say({ ok: true, action, fingerprint: s.fingerprint, status: s.status }), s.planDelayMs ?? 0);
else if (verb === 'run') setTimeout(() => say(s.run), s.runDelayMs ?? 0);
else if (verb === 'job') say(s.job);
else if (verb === 'failures') say({ ok: true, hours: 24, failures: [{ at: '2026-12-23T02:00:00Z', workflow: 'w', node: 'newer', code: '500', message: 'm' }, { at: '2026-12-23T01:00:00Z', workflow: 'w', node: 'older', code: null, message: '' }], unread: 0 });
else say({ ok: true, lines: s.lines ?? ['line one'] });
`;

/** 偽の kit：中継の state を読み書きするだけ。実行役が kit をどう呼ぶかを確かめる */
const FAKE_API = `export function createApi({ baseUrl, apiKey, headers, relay, allowWrite, fetchImpl }) {
  const call = async (method, body) => {
    if (method !== 'GET' && !allowWrite) throw new Error('read only');
    return JSON.parse(await (await fetchImpl(baseUrl + '/x', { method, headers, body })).text());
  };
  return { relay, apiKey, get: () => call('GET'), put: (v) => call('PUT', JSON.stringify(v)) };
}
`;
const FAKE_ENGINE = `export const ENGINE_FILES = Object.freeze(['n8n/scripts/lib/api.mjs', 'n8n/scripts/lib/fixer-api.mjs']);
const stored = (kind, live, extra) => ({ v: 1, kind, createdAt: new Date().toISOString(), liveSha256: live.version, ...extra });
export async function phoneProbe({ api }) { const s = await api.get(); return { ok: true, code: 'ok', version: s.version, problems: [], privateDetail: { hidden: 'PRIVATE-NAME' } }; }
export async function phoneDrift({ api }) { await api.get(); return { ok: true, code: 'ok', drift: true, count: 1, say: ['違いがある'], privateDetail: { hidden: 'PRIVATE-NAME' } }; }
export async function phonePlan({ api, manifest, templates, overrides, allow }) {
  const s = await api.get();
  if (manifest.refuse) return { ok: false, code: 'plan_needs_human', say: ['危ない変更がある'], stored: null, privateDetail: { why: 'PRIVATE-NAME' } };
  if (s.text === manifest.text) return { ok: false, code: 'no_changes', say: ['変わらない'], stored: null };
  return { ok: true, code: 'planned', say: ['録音の処理：文を直す'], stored: stored('phone.deploy', s, { allow, manifest, templates, overrides, say: ['録音の処理：文を直す'] }), privateDetail: { diff: 'PRIVATE-NAME' } };
}
export async function phoneApply({ api, stored: st, writeSnapshot }) {
  const s = await api.get();
  const snapshot = await writeSnapshot([{ text: s.text }], 'predeploy');
  if (s.failWrite) return { ok: false, code: 'failed_restored', say: ['戻した'], record: { snapshot } };
  await api.put({ ...s, text: st.manifest.text, version: s.version + 1 });
  return { ok: true, code: 'applied', say: ['書き込んで、確かめました'], record: { snapshot } };
}
export async function phoneRollbackPlan({ api, snapshot }) {
  const s = await api.get();
  if (s.text === snapshot[0].text) return { ok: false, code: 'no_changes', say: ['変わらない'] };
  return { ok: true, code: 'planned', say: ['前の文へ戻す'], stored: stored('phone.rollback', s, { snapshotSha256: snapshot[0].text, say: ['前の文へ戻す'] }) };
}
export async function phoneRollbackApply({ api, snapshot, writeSnapshot }) {
  const s = await api.get();
  const ref = await writeSnapshot([{ text: s.text }], 'prerollback');
  await api.put({ ...s, text: snapshot[0].text, version: s.version + 1 });
  return { ok: true, code: 'applied', say: ['戻した'], record: { snapshot: ref } };
}
`;

/** 中継の代わり。state は file（子 process からも同じ物を見る） */
export const relayFetch = (file) => async (url, init) => {
  const state = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(`${file}.seen`, JSON.stringify({ url, headers: init.headers, redirect: init.redirect }));
  if (init.method === 'PUT') { writeFileSync(file, init.body); return { text: async () => init.body }; }
  return { text: async () => JSON.stringify(state) };
};

const put = (file, data, mode = 0o600) => { writeFileSync(file, data); chmodSync(file, mode); };

export function makeEnv(t, { phone = true } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'fixer-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = (n, mode) => { const p = path.join(root, n); mkdirSync(p, { recursive: true }); chmodSync(p, mode); return p; };
  const etcDir = dir('etc', 0o755);
  const homeDir = dir('home', 0o700);
  const secrets = dir('home/secrets', 0o700);
  const bin = dir('bin', 0o755);
  const kitDir = dir('kit', 0o755);
  dir('kit/n8n/scripts/lib', 0o755);
  writeFileSync(path.join(kitDir, 'n8n/scripts/lib/api.mjs'), FAKE_API);
  writeFileSync(path.join(kitDir, 'n8n/scripts/lib/fixer-api.mjs'), FAKE_ENGINE);
  const keys = generateKeyPairSync('ed25519');
  put(path.join(etcDir, 'approval-public.pem'), keys.publicKey.export({ type: 'spki', format: 'pem' }), 0o644);
  const json = (name, v) => put(path.join(etcDir, name), JSON.stringify(v), 0o644);
  json('policy.json', { v: 1, sources: [SOURCE], channels: [CHANNEL], businesses: [BUSINESS] });
  json('vps.json', { v: 1, host: 'vps.example.invalid', user: 'e-nexus-fix', port: 22 });
  put(path.join(etcDir, 'known_hosts'), 'vps.example.invalid ssh-ed25519 AAAA\n', 0o644);
  if (phone) json('phone.json', { v: 1, url: 'https://relay.example.invalid', workflow_names: ['phone-ai-reception'] });
  put(path.join(secrets, 'id_ed25519'), `-----BEGIN OPENSSH PRIVATE KEY-----\n${PLANTED.sshKey}\n-----END OPENSSH PRIVATE KEY-----\n`);
  put(path.join(secrets, 'relay-key'), `${PLANTED.relay}\n`);
  put(path.join(secrets, 'cf-access-client-id'), PLANTED.accessId);
  put(path.join(secrets, 'cf-access-client-secret'), PLANTED.accessSecret);
  const sshPath = path.join(bin, 'ssh.mjs');
  put(sshPath, FAKE_SSH, 0o755);
  const vpsFile = path.join(bin, 'vps.json');
  const relayFile = path.join(root, 'relay.json');
  writeFileSync(vpsFile, JSON.stringify({ status: STATUS, fingerprint: 'a'.repeat(40), run: { ok: true, code: 'done', lines: ['n8n が応答した'] }, job: { ok: true, state: 'done', code: 'done', lines: [] } }));
  writeFileSync(relayFile, JSON.stringify({ text: 'old', version: 1 }));

  const cfgPath = path.join(root, 'cfg.json');
  const cfg = {
    etcDir, homeDir, ownerUid: process.getuid(), selfUid: process.getuid(), sshPath, kitDir, waitMs: 8000, pollMs: 30, pollMaxMs: 1500,
    childCommand: [process.execPath, HARNESS, cfgPath, '--child'],
  };
  writeFileSync(cfgPath, JSON.stringify({ ...cfg, relayFile }));

  const env = {
    root, etcDir, homeDir, secrets, keys, cfg, cfgPath, vpsFile, relayFile,
    deps: (over = {}) => resolveDeps({ ...cfg, fetchImpl: relayFetch(relayFile), ...over }),
    json,
    vps: (patch) => writeFileSync(vpsFile, JSON.stringify({ ...JSON.parse(readFileSync(vpsFile, 'utf8')), ...patch })),
    relay: () => JSON.parse(readFileSync(relayFile, 'utf8')),
    setRelay: (v) => writeFileSync(relayFile, JSON.stringify(v)),
    calls: (verb) => (existsSync(path.join(bin, 'calls.jsonl')) ? readFileSync(path.join(bin, 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : [])
      .filter((c) => !verb || c.command.split(' ')[0] === verb),
    send: (req, over) => handle(env.deps(over), Readable.from([Buffer.from(typeof req === 'string' ? req : JSON.stringify(req))])),
    async plan(action, extra = {}) {
      const r = await env.send({ op: 'plan', action, source: SOURCE, business: BUSINESS, ...extra });
      if (!r.ok) throw new Error(`plan refused: ${r.code}`);
      return r;
    },
    /** Hub と VPS がすることを、試験の鍵でする */
    approve(params, o = {}) {
      const task = { source: SOURCE, business: BUSINESS, intent: 'fix.run', params, ...o.task };
      const digest = contentDigest(task);
      const card = o.card ?? approvalCard({ ...task, class: 'human_required', content_digest: digest });
      const body = o.body ?? JSON.stringify({ v: 1, task_ref: o.taskRef ?? `fix-${String(params.plan).slice(3)}`, decision: o.decision ?? 'approve', confirm_code: digest.slice(0, 12), card });
      const sealed = sealApproval(HMAC_KEY, { channel: o.channel ?? CHANNEL, source: o.source ?? task.source, received_at: o.receivedAt ?? Date.now(), body, nonce: o.nonce ?? newNonce() }, { signingKey: o.signingKey === undefined ? keys.privateKey : o.signingKey });
      const { v, kind, sig, ...proof } = sealed;
      return { op: 'run', task, proof };
    },
    usedCount: () => (existsSync(path.join(homeDir, 'used')) ? readdirSync(path.join(homeDir, 'used')).length : 0),
  };
  return env;
}

export function filesUnder(dir) {
  return readdirSync(dir).flatMap((n) => { const p = path.join(dir, n); return statSync(p).isDirectory() ? filesUnder(p) : [p]; });
}
export async function until(check, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await check();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error('timed out');
}
