/** 実行役に入れる中身の組み立て（docs/repair.md §4） */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, appendFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, collect, importsOf } from '../scripts/fixer-build.mjs';
import { filesUnder, makeEnv } from './fixer-helpers.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const temp = (t) => { const d = realpathSync(mkdtempSync(path.join(tmpdir(), 'fixer-build-'))); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

test('同じ入力から同じ byte・MANIFEST は並び順で全部の file と合う・台帳は fix.run だけ', async (t) => {
  const env = makeEnv(t);
  const dir = temp(t);
  const a = await build({ repo, kit: env.cfg.kitDir, out: path.join(dir, 'a') });
  const b = await build({ repo, kit: env.cfg.kitDir, out: path.join(dir, 'b') });
  assert.equal(a.manifest, b.manifest);
  const listed = a.manifest.trim().split('\n').map((l) => l.split('  '));
  assert.deepEqual(listed.map(([, n]) => n), [...listed.map(([, n]) => n)].sort());
  assert.deepEqual(filesUnder(path.join(dir, 'a')).map((f) => path.relative(path.join(dir, 'a'), f)).sort(), [...listed.map(([, n]) => n), 'MANIFEST.sha256'].sort());
  for (const [hash, name] of listed) assert.equal(createHash('sha256').update(readFileSync(path.join(dir, 'b', name))).digest('hex'), hash, name);
  assert.ok(listed.some(([, n]) => n === 'app/kit/n8n/scripts/lib/fixer-api.mjs'));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path.join(dir, 'a/app/policies/task-hub/intents.json'), 'utf8')).intents), ['fix.run']);
  await assert.rejects(build({ repo, out: path.join(dir, 'a') }), /must not exist/);
});

test('組み立てた app/ だけで import が閉じている（別の場所で動く・version は MANIFEST の hash）', async (t) => {
  const dir = temp(t);
  const c = await build({ repo, out: path.join(dir, 'out') });
  const program = path.join(dir, 'out/app/scripts/fixer-op.mjs');
  const run = (input) => spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(program)}); const { resolveDeps } = await import(${JSON.stringify(path.join(dir, 'out/app/scripts/lib/fixer/env.mjs'))});
    const d = resolveDeps(); const { fixerVersion } = await import(${JSON.stringify(path.join(dir, 'out/app/scripts/lib/fixer/env.mjs'))}); console.log(fixerVersion(d), typeof m.handle, d.catalogPath.startsWith(${JSON.stringify(path.join(dir, 'out/app/'))}));`], { encoding: 'utf8', input });
  assert.equal(run('').stdout.trim(), `${c.version} function true`);
});

test('外へ出る import・名前の import・eval があれば作らない', async (t) => {
  assert.throws(() => importsOf('scripts/a.mjs', "import x from '../../etc/y.mjs';"), /outside app/);
  assert.throws(() => importsOf('scripts/a.mjs', "import x from 'left-pad';"), /not relative/);
  assert.throws(() => importsOf('scripts/a.mjs', "import {\n a,\n} from '/abs.mjs';"), /not relative/);
  assert.throws(() => importsOf('scripts/a.mjs', 'const m = await import(name);'), /dynamic import/);
  assert.throws(() => importsOf('scripts/a.mjs', 'eval("1")'), /eval/);
  assert.throws(() => importsOf('scripts/a.mjs', 'const f = new Function("x");'), /eval/);
  const dir = temp(t);
  for (const p of ['scripts', 'policies', 'deploy/macos/fixer']) cpSync(path.join(repo, p), path.join(dir, p), { recursive: true });
  appendFileSync(path.join(dir, 'scripts/lib/fixer/util.mjs'), '\nexport const x = () => eval("1");\n');
  await assert.rejects(collect({ repo: dir }), /eval/);
  const env = makeEnv(t);
  writeFileSync(path.join(env.cfg.kitDir, 'n8n/scripts/lib/api.mjs'), "import './extra.mjs';\n");
  writeFileSync(path.join(env.cfg.kitDir, 'n8n/scripts/lib/extra.mjs'), '\n');
  // 別 process（kit の import の cache を避ける）
  const r = spawnSync(process.execPath, [path.join(repo, 'scripts/fixer-build.mjs'), '--kit', env.cfg.kitDir, '--out', path.join(temp(t), 'o')], { encoding: 'utf8' });
  assert.match(r.stderr, /not in ENGINE_FILES/);
});
