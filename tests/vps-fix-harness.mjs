/** deploy/vps-fix を一時フォルダで動かす道具（作り物の docker・systemd・curl・ip）。鍵の試験と、3 層を通す試験が使う */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SRC = path.join(REPO, 'deploy/vps-fix');
export const PY = spawnSync('/bin/sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim();

/** 作り物の docker・systemctl・systemd-run・curl（状態は state.json） */
const FAKE = `#!${process.execPath}
const fs = require('fs'), path = require('path'), cp = require('child_process');
const root = __dirname + '/..', name = path.basename(__filename), args = process.argv.slice(2);
const load = () => JSON.parse(fs.readFileSync(root + '/state.json', 'utf8'));
const save = (s) => fs.writeFileSync(root + '/state.json', JSON.stringify(s));
fs.appendFileSync(root + '/calls', name + ' ' + args.join(' ') + '\\n');
const s = load();
// 「docker stop の途中」：何回か inspect した後で止まる
if (name === 'docker' && args[0] === 'inspect' && s.exitAfter !== undefined) { if (s.exitAfter === 0) { s.status = 'exited'; delete s.exitAfter; } else s.exitAfter -= 1; save(s); }
const out = (x) => process.stdout.write(String(x) + '\\n');
if (name === 'docker') {
  if (args[0] === 'inspect') {
    if (s.missing) process.exit(1);
    out(JSON.stringify([{ Name: '/n8n-test-1', Image: s.image, RestartCount: s.restarts,
      State: { Status: s.status, StartedAt: s.startedAt, ExitCode: 0, OOMKilled: false },
      Config: { Image: 'n8n:test', Labels: { 'com.docker.compose.project.working_dir': root + '/compose', 'com.docker.compose.service': 'n8n', 'com.docker.compose.project': 'proj' } },
      Mounts: [s.bind ? { Type: 'bind', Source: s.source || root + '/volume', Destination: '/home/node/.n8n' } : { Type: 'volume', Name: s.volume, Source: root + '/volume', Destination: '/home/node/.n8n' }],
      NetworkSettings: { Ports: s.bound ? { '5678/tcp': [{ HostIp: '192.0.2.10', HostPort: '5678' }] } : {}, Networks: { n: { IPAddress: s.status === 'running' ? '172.18.0.2' : '' } } } }]));
  } else if (args[0] === 'exec') { out(args.join(' ').includes('api.openai') ? '{"openai":401,"discord":200,"twilio":0}' : s.inside); }
  else if (args[0] === 'logs') { out(fs.readFileSync(root + '/n8n.log', 'utf8')); }
  else if (args[0] === 'image') out(s.tagImage || s.image);
  else if (args[0] === 'version') { if (s.dockerDown) process.exit(1); out('29.0'); }
  else if (args[0] === 'stop') { if (s.stopSlow) { s.exitAfter = 2; save(s); process.exit(1); } if (s.stopFail) process.exit(1); s.status = 'exited'; save(s); }
  else if (args[0] === 'start') { if (s.startFail) process.exit(1); s.status = 'running'; s.bound = !s.startNoBind; s.inside = 200; save(s);
  } else if (args[0] === 'compose') { if (s.composeFail) process.exit(1); s.status = 'running'; s.bound = !s.recreateNoBind; s.inside = 200; if (s.movedTo) s.source = s.movedTo; save(s); }
} else if (name === 'ip') { if (s.ipFail) process.exit(1); out('1: lo    inet 127.0.0.1/8 scope host lo'); if (!s.noAddr) out('2: tailscale0    inet 192.0.2.10/32 scope global tailscale0'); }
else if (name === 'curl') { out(s.status === 'running' && s.bound ? s.host : '000'); }
else if (name === 'systemctl') {
  if (args[0] === 'is-system-running') out(s.stopping ? 'stopping' : 'running');
  if (args[0] === 'is-active') { if (s.isActiveError) process.exit(1); out(s.unitActive ? 'active' : 'inactive'); process.exit(s.unitActive ? 0 : 3); }
  if (args.includes('MainPID')) out(s.pidDrift && fs.readFileSync(root + '/calls', 'utf8').includes('docker stop') && args.at(-1) === 'cloudflared' ? 999 : 100);
  else if (args.includes('After')) out('network.target tailscaled.service');
} else if (name === 'systemd-run') {
  if (s.runFail) process.exit(1);
  const i = args.findIndex((a, n) => a.startsWith('/') && args[n - 1] !== '-p' && args[n - 1] !== '--unit');
  const cmd = args.slice(i), post = args.find((a) => a.startsWith('ExecStopPost=')).slice(13).split(' ');
  if (s.neverStart) process.exit(0);
  const sh = (c) => "'" + c.join("' '") + "'";
  // 本物の unit と同じく、呼び手の lock とは別に後で動き、終わり（kill を含む）には ExecStopPost が動く
  const child = cp.spawn('/bin/sh', ['-c', 'sleep ' + (s.delay || 0.2) + '; ' + sh(cmd) + ' >/dev/null 2>&1; ' + sh(post) + ' >/dev/null 2>&1'], { detached: true, stdio: 'ignore' });
  child.unref();
}
`;

export function world(over = {}, conf = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'vps-fix-'));
  const p = (...a) => path.join(root, ...a);
  for (const d of ['bin', 'compose', 'volume', 'state', 'maint', 'guard']) mkdirSync(p(d));
  writeFileSync(p('compose/compose.yaml'), 'services: { n8n: {} }\n');
  writeFileSync(p('volume/blob'), 'x'.repeat(1000));
  writeFileSync(p('n8n.log'), '2026-12-23T01:02:03.004Z Editor is now accessible via: http://192.0.2.10:5678/\nBearer abcdefghijklmnop from +81 90-1234-5678 a@b.example.com 文字起こしの中身\n');
  writeFileSync(p('meminfo'), 'MemTotal: 2000000 kB\nMemAvailable:  512000 kB\n');
  writeFileSync(p('state.json'), JSON.stringify({ status: 'running', startedAt: '2026-12-23T00:00:00Z', restarts: 2, image: 'sha256:img1', volume: 'n8n_data', bound: true, host: 200, inside: 200, ...over }));
  writeFileSync(p('calls'), '');
  for (const b of ['ip', 'docker', 'curl', 'systemctl', 'systemd-run', 'journalctl']) { writeFileSync(p('bin', b), FAKE); chmodSync(p('bin', b), 0o755); }
  const config = {
    container: 'n8n-test-1', bind: '192.0.2.10', watched: ['cloudflared', 'docker'],
    paths: { state: p('state'), maint: p('maint'), meminfo: p('meminfo'), guard_dropin: p('guard/dropin'), guard_script: p('guard/script') },
    bin: { ip: p('bin/ip'), docker: p('bin/docker'), curl: p('bin/curl'), systemctl: p('bin/systemctl'), systemd_run: p('bin/systemd-run'), journalctl: p('bin/journalctl') },
    wait: { tries: 3, nap: 0, settle: 0, run: 15, lock: 5, grace: 0, recheck: 0, stop_window: 3, retry_gap: 0 }, ...conf,
  };
  writeFileSync(p('fix.json'), JSON.stringify(config));
  const src = readFileSync(path.join(SRC, 'fix'), 'utf8');
  assert.equal(src.split("CONFIG = '/etc/e-nexus/fix.json'").length, 2);
  writeFileSync(p('fix'), src.replace("CONFIG = '/etc/e-nexus/fix.json'", `CONFIG = '${p('fix.json')}'`));
  const fix = (...argv) => {
    const r = spawnSync(PY, ['-I', p('fix'), ...argv], { encoding: 'utf8', timeout: 40_000 });
    assert.equal(r.stdout.trim().split('\n').length, 1, `1 行：${r.stdout}${r.stderr}`);
    assert.ok(Buffer.byteLength(r.stdout) <= 64 * 1024);
    return JSON.parse(r.stdout);
  };
  const state = (patch) => { const s = { ...JSON.parse(readFileSync(p('state.json'), 'utf8')), ...patch }; writeFileSync(p('state.json'), JSON.stringify(s)); return s; };
  const calls = () => readFileSync(p('calls'), 'utf8');
  const docker = () => calls().split('\n').filter((l) => /^docker (stop|start|compose)/.test(l));
  return { p, fix, state, calls, docker, fp: () => fix('plan', 'n8n.restart').fingerprint, close: () => rmSync(root, { recursive: true, force: true }) };
}
