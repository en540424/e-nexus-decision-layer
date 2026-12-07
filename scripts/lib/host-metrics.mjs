/**
 * Mac mini 本体の軽い計測（2026-12-07・Human 発注「Mac mini 本体の監視を Duet から」）。
 * 読むだけの短いコマンド（sysctl・vm_stat・ps・ioreg・pgrep）と statfs だけ。各 3 秒で切る・常駐しない。
 * 仮想マシン（Parallels）は process の有無と RSS を ps で見るだけ：Parallels の CLI・VM・その中の物には触らない（止める・設定を変える経路は無い）。
 * 名前・ホスト名・ユーザー名・IP は集めない（数値と水準だけ）。
 * 結果は store の host-metrics.json に置き、maxAgeMs（既定 4 分）より新しければ計り直さない（5 分の回・status.query の詳細で共有）。
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, renameSync, statfsSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const GIB = 1024 ** 3;
const r1 = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
const iso = (ms) => new Date(ms).toISOString();

function sh(run, cmd, args) {
  const r = run(cmd, args, { encoding: 'utf8', timeout: 3000, maxBuffer: 1024 * 1024 });
  return r.status === 0 && !r.error ? String(r.stdout) : null;
}

/** vm_stat の「Pages xxx: n.」を数に */
export function parseVmStat(text) {
  const out = {};
  const page = Number(/page size of (\d+) bytes/.exec(text ?? '')?.[1] ?? 16384);
  for (const m of String(text ?? '').matchAll(/^"?([A-Za-z][A-Za-z -]+?)"?:\s+(\d+)\.?$/gm)) out[m[1].trim().toLowerCase()] = Number(m[2]);
  return { page, ...out };
}
/** vm.swapusage：「total = 1024.00M  used = 73.06M  free = …」 */
export function parseSwap(text) {
  const unit = (v, u) => Number(v) * ({ K: 1 / (1024 * 1024), M: 1 / 1024, G: 1 }[u] ?? 0);
  const g = (k) => { const m = new RegExp(`${k} = ([\\d.]+)([KMG])`).exec(text ?? ''); return m ? unit(m[1], m[2]) : null; };
  return { total_gib: r1(g('total')), used_gib: r1(g('used')) };
}

export function collectHostMetrics({ run = spawnSync, now = Date.now(), statfs = statfsSync } = {}) {
  const m = { kind: 'host_metrics', v: 1, collected_at: iso(now) };
  // メモリ
  const memsize = Number(sh(run, '/usr/sbin/sysctl', ['-n', 'hw.memsize']));
  const vm = parseVmStat(sh(run, '/usr/bin/vm_stat', []));
  const pg = (k) => (Number.isFinite(vm[k]) ? (vm[k] * vm.page) / GIB : null);
  const level = Number(sh(run, '/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']));
  // 空きの割合は sysctl で読む（memory_pressure は圧力をかける道具でもある＝使わない・監査 14）
  const freePct = Number(sh(run, '/usr/sbin/sysctl', ['-n', 'kern.memorystatus_level']));
  const wired = pg('pages wired down');
  const compressed = pg('pages occupied by compressor');
  const anon = pg('anonymous pages');
  const purgeable = pg('pages purgeable');
  const appMem = anon !== null ? anon - (purgeable ?? 0) : null;
  m.memory = {
    total_gib: memsize ? r1(memsize / GIB) : null,
    used_gib: [appMem, wired, compressed].every((x) => x !== null) ? r1(appMem + wired + compressed) : null, // 「使用済み」＝App＋固定＋圧縮（アクティビティモニタに近い）
    app_gib: r1(appMem), wired_gib: r1(wired), compressed_gib: r1(compressed), free_gib: r1(pg('pages free')),
    pressure: { 1: 'normal', 2: 'warn', 4: 'critical' }[level] ?? 'unknown',
    pressure_free_percent: Number.isFinite(freePct) ? freePct : null,
  };
  m.swap = parseSwap(sh(run, '/usr/sbin/sysctl', ['-n', 'vm.swapusage']));
  // SSD（データの volume＝APFS の container の空き）
  try {
    const s = statfs('/System/Volumes/Data');
    const total = (s.blocks * s.bsize) / GIB;
    const free = (s.bavail * s.bsize) / GIB;
    m.disk = { total_gib: r1(total), free_gib: r1(free), used_gib: r1(total - free), used_percent: total ? Math.round(((total - free) / total) * 100) : null };
  } catch { m.disk = null; }
  // CPU（全 process の %CPU の和を論理 CPU の数で割る・load average）と稼働時間
  const ncpu = Number(sh(run, '/usr/sbin/sysctl', ['-n', 'hw.ncpu'])) || null;
  const sum = String(sh(run, '/bin/ps', ['-A', '-o', '%cpu=']) ?? '').split('\n').reduce((a, x) => a + (Number(x) || 0), 0);
  const load = /\{\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(sh(run, '/usr/sbin/sysctl', ['-n', 'vm.loadavg']) ?? '');
  const boot = Number(/sec = (\d+)/.exec(sh(run, '/usr/sbin/sysctl', ['-n', 'kern.boottime']) ?? '')?.[1]);
  m.cpu = { logical_cpus: ncpu, usage_percent: ncpu ? Math.min(100, Math.round(sum / ncpu)) : null, load_avg: load ? load.slice(1, 4).map(Number) : null };
  m.uptime_hours = Number.isFinite(boot) && boot > 0 ? r1((now / 1000 - boot) / 3600) : null;
  // GPU（取れる指標だけ：Apple の GPU の利用率）
  const io = sh(run, '/usr/sbin/ioreg', ['-r', '-d', '1', '-c', 'IOAccelerator']) ?? '';
  const gpu = /"Device Utilization %"=(\d+)/.exec(io);
  const gpuMem = /"In use system memory"=(\d+)/.exec(io);
  m.gpu = gpu ? { utilization_percent: Number(gpu[1]), in_use_memory_gib: gpuMem ? r1(Number(gpuMem[1]) / GIB) : null } : null;
  // 仮想マシン（process の有無と使っているメモリだけ。触らない）
  const pids = String(sh(run, '/usr/bin/pgrep', ['-x', 'prl_vm_app']) ?? '').split('\n').filter((x) => /^\d+$/.test(x));
  let rss = 0;
  for (const pid of pids.slice(0, 4)) rss += Number(sh(run, '/bin/ps', ['-o', 'rss=', '-p', pid])) || 0;
  m.windows_vm = { process: pids.length ? 'running' : 'not_found', count: pids.length, rss_gib: pids.length ? r1((rss * 1024) / GIB) : null, note: 'process check only; the VM is never touched' };
  return m;
}

/** 新しい計測を使い回す（maxAgeMs 以内）か計り直して store の file に置く。失敗しても例外にしない（null） */
export function hostMetrics({ dir, now = Date.now(), maxAgeMs = 240_000, collect = collectHostMetrics, run } = {}) {
  const file = path.join(dir, 'host-metrics.json');
  try {
    const old = JSON.parse(readFileSync(file, 'utf8').slice(0, 16384));
    const t = Date.parse(old.collected_at);
    if (Number.isFinite(t) && now - t >= 0 && now - t < maxAgeMs) return old;
  } catch { /* 無い・壊れた */ }
  try {
    const m = collect({ now, ...(run ? { run } : {}) });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(m), { mode: 0o600 });
    renameSync(tmp, file);
    return m;
  } catch { return null; }
}
