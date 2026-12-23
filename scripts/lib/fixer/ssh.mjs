/**
 * VPS への道（docs/repair.md §6・§12）。enexus の設定・agent・socket を一切使わないよう、option は全部ここに書く。
 * 送れる命令は下の表だけ。返事は JSON 1 行・64 KiB まで。
 */
import { spawn } from 'node:child_process';
import { loadVps } from './env.mjs';
import { fail, isPlain } from './util.mjs';

export const SSH_MAX_OUTPUT = 64 * 1024;
export const VPS_ACTIONS = Object.freeze(['n8n.restart', 'n8n.recreate']);
const HEX40 = /^[0-9a-f]{40}$/;
const hex = (s) => (HEX40.test(s) ? s : fail('bad_argument'));
const act = (a) => (VPS_ACTIONS.includes(a) ? a : fail('bad_argument'));
const COMMANDS = Object.freeze({
  status: () => 'status',
  logs: () => 'logs',
  failures: () => 'failures',
  guard: () => 'guard',
  plan: (a) => `plan ${act(a)}`,
  // was：plan の時の状態。down で作った plan は、直っていれば VPS の側でも実行しない（already_ok）
  run: (a, fingerprint, id, was) => `run ${act(a)} ${hex(fingerprint)} ${hex(id)} was=${was === 'up' ? 'up' : 'down'}`,
  job: (id) => `job ${hex(id)}`,
});

export function sshArgs(vps, command) {
  const o = (v) => ['-o', v];
  return [
    '-F', '/dev/null', '-i', vps.key,
    ...o('IdentitiesOnly=yes'), ...o('IdentityAgent=none'), ...o('BatchMode=yes'), ...o('PreferredAuthentications=publickey'),
    ...o('StrictHostKeyChecking=yes'), ...o(`UserKnownHostsFile=${vps.knownHosts}`), ...o(`GlobalKnownHostsFile=${vps.knownHosts}`), ...o('UpdateHostKeys=no'),
    ...o('ConnectTimeout=10'), ...o('ServerAliveInterval=10'), ...o('ServerAliveCountMax=3'),
    ...o('ClearAllForwardings=yes'), ...o('ForwardAgent=no'), ...o('ForwardX11=no'), ...o('PermitLocalCommand=no'), ...o('ControlMaster=no'), ...o('ControlPath=none'),
    '-T', '-p', String(vps.port), '-l', vps.user, '--', vps.host, command,
  ];
}

function exec(deps, args) {
  return new Promise((resolve, reject) => {
    // 承認を使う前の確かめには全体の期限がある（run.mjs）。過ぎていれば起こさない
    if (deps.signal?.aborted) { reject('ssh_timeout'); return; }
    const child = spawn(deps.sshPath, args, { stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin', HOME: deps.homeDir } });
    const chunks = [];
    let size = 0;
    let why = null;
    const stop = (code) => { why ??= code; child.kill('SIGKILL'); };
    const timer = setTimeout(() => stop('ssh_timeout'), deps.sshTimeoutMs);
    const late = () => stop('ssh_timeout');
    deps.signal?.addEventListener('abort', late, { once: true });
    child.stdout.on('data', (d) => { size += d.length; if (size > SSH_MAX_OUTPUT) stop('ssh_output_too_large'); else chunks.push(d); });
    child.on('error', () => { why ??= 'ssh_failed'; });
    child.on('close', (status) => {
      clearTimeout(timer);
      deps.signal?.removeEventListener('abort', late);
      if (why) reject(why); else resolve({ status, text: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

export async function vpsCall(deps, verb, ...args) {
  if (!Object.hasOwn(COMMANDS, verb)) fail('bad_argument');
  const command = COMMANDS[verb](...args);
  const vps = loadVps(deps);
  let r;
  try { r = await exec(deps, sshArgs(vps, command)); } catch (code) { fail(typeof code === 'string' ? code : 'ssh_failed'); }
  const lines = r.text.replace(/\n$/, '').split('\n');
  let v = null;
  if (lines.length === 1) { try { v = JSON.parse(lines[0]); } catch { /* 下で断る */ } }
  if (!isPlain(v) || typeof v.ok !== 'boolean') fail(r.status === 0 ? 'ssh_bad_output' : 'ssh_failed');
  return v;
}

const VERDICTS = ['healthy', 'unbound', 'blocked', 'notready', 'missing'];
const short = (v) => v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= 80);
const flat = (v) => isPlain(v) && Object.values(v).every(short);
/** status の形。知らない項目は捨て、知っている項目の型が違えば断る */
export function statusShape(v) {
  if (!isPlain(v) || !VERDICTS.includes(v.verdict) || !isPlain(v.container) || !isPlain(v.reach)) fail('ssh_bad_output');
  const c = v.container;
  const out = {
    verdict: v.verdict,
    container: { status: c.status ?? null, started_at: c.started_at ?? null, restarts: c.restarts ?? null, exit_code: c.exit_code ?? null, oom: c.oom ?? null },
    reach: { inside: v.reach.inside ?? null, host: v.reach.host ?? null },
    bound: v.bound ?? null, outside: v.outside ?? null, guard: v.guard ?? null, mem_free_mb: v.mem_free_mb ?? null, disk_free_gb: v.disk_free_gb ?? null,
  };
  const ok = flat(out.container) && flat(out.reach) && short(out.bound) && (short(out.guard) || flat(out.guard)) && (out.outside === null || flat(out.outside)) && short(out.mem_free_mb) && short(out.disk_free_gb);
  // data_mb（控えるデータの大きさ）は無くてもよい。あるなら 0 以上の整数
  const data = v.data_mb ?? null;
  if (!ok || (data !== null && !(Number.isSafeInteger(data) && data >= 0))) fail('ssh_bad_output');
  return { ...out, data_mb: data };
}
