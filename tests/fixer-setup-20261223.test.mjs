/**
 * deploy/macos/fixer/setup.sh と deploy/vps-fix/vps-setup.sh の通し稽古（2026-12-23・docs/repair.md）。
 * 端末（pty）で聞かれた文に答える。sudo・Keychain・ssh・dscl・VPS の 3 つの道具は偽物（tests/fixer-setup-helper.mjs）。通信なし・本物の sudo なし。
 * どの回も：最後の行が RESULT・秘密の値がどこにも出ない・一時 folder が消える・process が残らない・60 秒以内。
 * macOS と root 所有の /usr/local/bin/node が要る（setup.sh が本物の path の持ち主を確かめるため）。無ければ飛ばす。
 */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { allText, defaultArgs, leftovers, makeWorld, REPO, rules, run, SECRETS, SKIP, SOURCE } from './fixer-setup-helper.mjs';

const nodeOk = () => { try { return statSync('/usr/local/bin/node').uid === 0; } catch { return false; } };
const skip = process.platform !== 'darwin' || !nodeOk() || !existsSync('/usr/bin/python3') ? 'macOS と root 所有の /usr/local/bin/node が要る' : false;
const REAL_KIT = [process.env.FIXER_REHEARSAL_KIT, path.resolve(REPO, '..', 'e-nexus-phone-ai-kit'), path.resolve(REPO, '..', '..', '..', 'e-nexus-phone-ai-kit')].find((d) => d && existsSync(path.join(d, 'n8n/scripts/lib/fixer-api.mjs')));

const STOPPED = /承認は止めたままです。同じ 1 行をもう一度流すと、ここから続けられます/;
const mode = (file) => statSync(file).mode & 0o777;
const sudoersLine = (w) => `enexus ALL=(enexus-fixer) NOPASSWD: ${w.base}/fix-op ""\n`;
const hubConfig = (w) => JSON.parse(w.read(w.config));
const lastJson = (w) => JSON.parse(w.read(path.join(w.state, 'last.json')));

/** どの回にも当てはまること */
function invariants(w, r, result) {
  assert.ok(r.eof, `端末をつかんだままの process がある／終わらない：\n${r.out}`);
  assert.ok(r.seconds < 60, `60 秒を超えた（${r.seconds}）`);
  assert.equal(r.result, result, r.out);
  assert.equal(r.echo, 'echo', '終わった後の端末で文字が見えない');
  assert.deepEqual(readdirSync(w.tmp), [], '一時 folder が残っている');
  assert.deepEqual(leftovers(w), [], 'process が残っている');
  const relayKey = w.read(path.join(w.fixHome, 'secrets', 'relay-key'))?.trim();
  const secrets = [SECRETS.cfId, SECRETS.cfSecret, SECRETS.apiKey, SECRETS.botKey, 'old-bot-key-in-keychain', ...(relayKey ? [relayKey] : [])];
  const places = { screen: r.out, state: allText(w.state), calls: w.calls(), tmp: allText(w.tmp), hub: allText(path.dirname(w.config)), base: allText(w.base), vpsTmp: allText(path.join(w.vpsRoot, 'root')) };
  for (const [where, text] of Object.entries(places)) for (const s of secrets) assert.ok(!text.includes(s), `秘密の値が ${where} に出た（${s.slice(0, 6)}…）`);
  const clip = w.read(path.join(w.F, 'clipboard'));
  if (clip !== null) assert.equal(clip, '', 'copy した物が残っている');
  assert.deepEqual(readdirSync(path.join(w.vpsRoot, 'root')), [], 'VPS の一時 folder が残っている');
  assert.ok(!w.has(path.join(w.F, 'enabled_while_rotating')), '鍵の作り直しの間に実行役が有効だった');
  assert.ok(!w.read(path.join(w.F, 'key_in_file')), 'Duet の新しい鍵が file にあった');
}

async function withWorld(fn, opts) {
  const w = await makeWorld(opts);
  try { await fn(w); } finally { w.cleanup(); }
}
/** 1 回動かして共通の確かめ */
async function go(w, result, opts) {
  const r = await run(w, opts);
  invariants(w, r, result);
  return r;
}
const enabled = (w) => w.has(w.sudoers);
const untouched = (w) => {
  for (const p of [w.fixHome, w.base, w.sudoers, w.managed, path.join(w.F, 'users', 'enexus-fixer')]) assert.ok(!w.has(p), `${p} ができている`);
  assert.equal(w.keychain().length, 2, 'Keychain が変わった');
  assert.deepEqual(hubConfig(w).sources[SOURCE].intents, ['status.query', 'note.record']);
  assert.ok(!/^ssh /m.test(w.calls()), 'ssh が動いた');
};

function assertInstalled(w, { phone = true, paused = 0 } = {}) {
  assert.equal(w.read(w.sudoers), sudoersLine(w));
  assert.equal(mode(w.sudoers), 0o440);
  assert.ok(!w.has(`${w.sudoers}.new`));
  assert.equal(mode(w.fixHome), 0o700);
  assert.equal(mode(path.join(w.fixHome, 'secrets')), 0o700);
  for (const f of ['id_ed25519', 'relay-key']) assert.equal(mode(path.join(w.fixHome, 'secrets', f)), 0o600, f);
  assert.equal(mode(w.base), 0o755);
  assert.equal(mode(path.join(w.base, 'fix-op')), 0o755);
  assert.equal(mode(path.join(w.base, 'MANIFEST.sha256')), 0o644);
  assert.ok(!w.has(`${w.base}.new`));
  for (const f of ['approval-public.pem', 'policy.json', 'vps.json', 'known_hosts', ...(phone ? ['phone.json'] : [])]) assert.equal(mode(path.join(w.base, 'etc', f)), 0o644, f);
  assert.equal(w.has(path.join(w.base, 'etc', 'phone.json')), phone);
  assert.deepEqual(JSON.parse(w.read(path.join(w.base, 'etc', 'policy.json'))), { v: 1, sources: [SOURCE], channels: ['vps-intake'], businesses: ['e-nexus'] });
  assert.deepEqual(JSON.parse(w.read(path.join(w.base, 'etc', 'vps.json'))), { v: 1, host: 'vps.invalid', user: 'e-nexus-fix', port: 22 });
  assert.match(w.read(path.join(w.base, 'etc', 'known_hosts')), /^vps\.invalid ssh-ed25519 AAAA\S+\n$/);
  assert.match(w.read(path.join(w.base, 'etc', 'approval-public.pem')), /^-----BEGIN PUBLIC KEY-----\n[^\n]+\n-----END PUBLIC KEY-----\n$/);
  assert.match(w.read(w.managed), /approve_task[\s\S]*reject_task/);
  assert.deepEqual(w.keychain(), ['E-NEXUS_edl_task-intake-url']);
  const c = hubConfig(w);
  assert.deepEqual(c.sources[SOURCE].intents, ['status.query', 'note.record', 'fix.check', 'fix.prepare']);
  assert.deepEqual(c.sources[SOURCE].business_intents['e-nexus'], ['status.query', 'fix.check', 'fix.prepare']);
  assert.deepEqual(c.fix, { kit_dir: w.kit });
  const last = lastJson(w);
  assert.equal(last.paused, paused);
  assert.equal(last.result, 'ok');
  assert.equal(last.reason, `paused=${paused}`);
  assert.equal(last.vps, 'healthy');
  assert.equal(w.has(path.join(w.vpsRoot, 'etc/e-nexus/task-intake.approvals-paused')), paused === 1);
}

describe('fixer setup の通し稽古', { skip, concurrency: 4 }, () => {
  test('全部「はい」：Cloudflare・n8n の API キー・Duet の鍵の作り直し', () => withWorld(async (w) => {
    const r = await go(w, 'RESULT OK');
    assertInstalled(w);
    assert.equal(lastJson(w).phone, 'ok', r.out);
    assert.match(r.out, /OK 直しの鍵で VPS の様子が読めた（n8n：正常）/);
    assert.ok(!r.out.includes('まだ残っていること'));
    assert.match(r.out, /Mac には保存しない。作る間だけ Mac を通る/);
    assert.match(r.out, /左下の名前 → Sign out/);
    assert.ok(r.out.indexOf('Sign out') < r.out.indexOf('Duet の鍵を新しくしました'));
    assert.match(r.out, /VPS \| 承認の受け口：始めます/);
    assert.ok(!/VPS \| (READY|DONE|STEP|APPROVAL_PUBLIC_KEY|HOSTKEY)/.test(r.out), r.out);
    // 鍵の作り直しは、実行役を有効にする前
    assert.ok(r.out.indexOf('2 つとも「常に確認」') < r.out.indexOf('OK 実行役が答え'));
    const secret = (f) => w.read(path.join(w.fixHome, 'secrets', f));
    assert.equal(secret('cf-access-client-id'), `${SECRETS.cfId}\n`);
    assert.equal(secret('cf-access-client-secret'), `${SECRETS.cfSecret}\n`);
    assert.equal(w.read(path.join(w.vpsRoot, 'etc/e-nexus/n8n-relay-api-key')), `${SECRETS.apiKey}\n`);
    const history = w.read(path.join(w.F, 'clipboard.history'));
    assert.ok(history.includes('https://intake.example.invalid/mcp') && history.includes(SECRETS.botKey));
    // 鍵の hash は改行を除いた中身
    const hash = createHash('sha256').update(secret('relay-key').trim()).digest('hex');
    assert.ok(w.calls().includes(`--relay-hash ${hash}`));
    assert.match(w.calls(), /^ssh -T -F \/dev\/null -o ControlMaster=no -o ControlPath=none -o IdentityAgent=none .*ForwardAgent=no/m);
    assert.equal(w.calls().match(/^ssh /gm).length, 1, 'ssh は 1 回だけ');
  }));

  test('全部 Enter で飛ばす', () => withWorld(async (w) => {
    const r = await go(w, 'RESULT OK', { answers: rules(SKIP) });
    assertInstalled(w, { phone: false });
    assert.equal(lastJson(w).phone, 'not_configured');
    assert.match(r.out.replaceAll('\r', ''), /まだ残っていること\n残り：電話 AI の道[^\n]*\nRESULT OK/);
    assert.ok(!w.has(path.join(w.F, 'clipboard')));
  }));

  test('Cloudflare に y の後、ホスト名で Enter・Client ID で Enter は飛ばすだけ。全角の ｙ も はい', () => withWorld(async (w) => {
    await go(w, 'RESULT OK', { answers: rules({ host: '', wantApi: '', rotate: '', proceed: 'ｙ' }) });
    assertInstalled(w, { phone: false });
    await go(w, 'RESULT OK', { answers: rules({ cfId: '', wantApi: '', rotate: '' }) });
    assertInstalled(w, { phone: false });
  }));

  test('2 回目：同じ結果・phone.json と設定は 1 回分・鍵は作り直さない', () => withWorld(async (w) => {
    await go(w, 'RESULT OK');
    const before = { key: w.read(path.join(w.fixHome, 'secrets', 'id_ed25519')), relay: w.read(path.join(w.fixHome, 'secrets', 'relay-key')), phone: w.read(path.join(w.base, 'etc', 'phone.json')), users: w.read(path.join(w.F, 'users', 'enexus-fixer')) };
    await go(w, 'RESULT OK', { answers: rules(SKIP) });
    assertInstalled(w);
    assert.equal(w.read(path.join(w.fixHome, 'secrets', 'id_ed25519')), before.key);
    assert.equal(w.read(path.join(w.fixHome, 'secrets', 'relay-key')), before.relay);
    assert.equal(w.read(path.join(w.base, 'etc', 'phone.json')), before.phone);
    assert.equal(w.read(path.join(w.F, 'users', 'enexus-fixer')), before.users);
  }));

  test('最後の問いに N：何も変えない', () => withWorld(async (w) => {
    const r = await go(w, 'RESULT NG cancelled', { answers: rules({ proceed: 'n' }) });
    assert.match(r.out, /まだ何も変えていません/);
    untouched(w);
  }));

  test('塞げない危険は、進めるかの問いの直前に 1 回だけ出る。N なら何も変えない', () => withWorld(async (w) => {
    const r = await go(w, 'RESULT NG cancelled', { answers: rules({ proceed: 'N' }) });
    const lines = r.out.replaceAll('\r', '').split('\n').filter((l) => l !== '');
    const q = lines.findIndex((l) => l.startsWith('この危険も分かった上で、この内容で進めますか？'));
    assert.ok(q > 6, r.out);
    assert.deepEqual(lines.slice(q - 6, q), [
      '知っておいてほしい危険（これは仕組みでは塞げません）',
      '  この Mac には、あなたの Claude のログインがあります。悪いプログラムがこの Mac で動くと、そのログインで、あなたが押さなくても承認の窓口を呼べる可能性があります（準備の plan も自分で作れます）。',
      '  できてしまうこと：n8n の起動し直しと箱の作り直し（1 時間に 4 回・1 日に 10 回まで。その間、電話の受付が数分ずつ止まる）・電話 AI の会社名やモデルなど決めた値の書き換え・前の状態へ戻すこと。前からある承認カード（Claude Code の開始など）も同じです。サーバーを自由に操作することはできません。',
      '  悪いプログラムにも効く守り：決めた操作だけ・回数の上限・結果の記録。Claude の中の AI にだけ効く守り：Claude Code の禁止・コネクタの「常に確認」。',
      '  この準備の間は、もし悪いプログラムがもう動いていると、入れる物をすり替えられる可能性があります。',
      '  もっと固くする方法（電話の認証アプリの 6 桁を足す など）は、後から選べます。',
    ]);
    assert.equal(r.out.split('知っておいてほしい危険').length, 2);
    untouched(w);
  }));

  for (const [name, key, how] of [['URL を貼る所で Ctrl-C', 'url', '<INT>'], ['鍵を貼る所で TERM', 'value', '<TERM>'], ['URL を貼る所で端末が閉じる（HUP）', 'url', '<HUP>']]) {
    test(`作り直しの後、${name}：止めたままと言い、次の回は作り直しを勧める`, () => withWorld(async (w) => {
      const r = await go(w, 'RESULT NG interrupted', { answers: rules({ wantApi: '', [key]: how }) });
      assert.match(r.out, STOPPED);
      assert.equal(lastJson(w).paused, 1);
      assert.equal(lastJson(w).reason, 'interrupted');
      assert.ok(!enabled(w));
      const second = await go(w, 'RESULT OK', { answers: rules({ wantApi: '' }) });
      assert.match(second.out, /新しい鍵はもう取り出せません。もう一度作り直してください（コネクタを新しい鍵で足し直せている時だけ N）/);
      assertInstalled(w);
      assert.ok(!w.has(path.join(w.state, 'rotation-unfinished')) && !w.has(path.join(w.state, 'approvals-stopped')));
    }));
  }

  test('作り直しが途中で、N（もう足し直せた）：「常に確認」を聞いて開ける', () => withWorld(async (w) => {
    await go(w, 'RESULT NG interrupted', { answers: rules({ wantApi: '', value: '<INT>' }) });
    const second = await go(w, 'RESULT OK', { answers: rules(SKIP) });
    assert.match(second.out, /承認の窓口を開けました/);
    assertInstalled(w);
    assert.ok(!w.has(path.join(w.state, 'rotation-unfinished')));
  }));

  test('「常に確認」の問いで Ctrl-C：止めたままと言う・次の回は作り直しではなく「常に確認」を聞く', () => withWorld(async (w) => {
    const r = await go(w, 'RESULT NG interrupted', { answers: rules({ wantApi: '', confirm: '<INT>' }) });
    assert.match(r.out, STOPPED);
    const second = await go(w, 'RESULT OK', { answers: rules(SKIP) });
    assert.ok(!second.out.includes('新しい鍵はもう取り出せません'));
    assertInstalled(w);
  }));

  test('作り直して「常に確認」に N でも実行役は有効にする。その後の確かめの NG も、止めたままと言う', () => withWorld(async (w) => {
    w.flag('fixer_silent');
    const r = await go(w, 'RESULT NG fixer_not_answering', { answers: rules({ wantApi: '', confirm: 'n' }) });
    assert.match(r.out, STOPPED);
    assert.equal(lastJson(w).paused, 1);
  }));

  test('受け口の URL が無いのに作り直し：何も変えない', () => withWorld(async (w) => {
    rmSync(path.join(w.F, 'keychain', 'E-NEXUS_edl_task-intake-url'));
    await go(w, 'RESULT NG no_intake_url');
    assert.ok(!w.has(w.fixHome) && !/^ssh /m.test(w.calls()));
  }));

  test('--hub：無い・古い・手が入っているなら何も変えない。同じ commit できれいなら通る・link も同じ場所', () => withWorld(async (w) => {
    const withHub = (hub) => { const a = defaultArgs(w); a.splice(a.indexOf('--hub'), 2, ...(hub ? ['--hub', hub] : [])); return a; };
    const hub = path.join(w.root, 'hub-checkout');
    await go(w, 'RESULT NG hub_not_same', { args: withHub(null) });
    await go(w, 'RESULT NG hub_not_same', { args: withHub(path.join(w.root, 'nowhere')) });
    w.git(w.root, 'clone', '-q', '--no-hardlinks', w.repo, hub);
    writeFileSync(path.join(hub, 'scripts', 'extra.mjs'), '\n');
    await go(w, 'RESULT NG hub_not_same', { args: withHub(hub) });
    w.commit(hub, 'scripts/extra.mjs', '\n');
    await go(w, 'RESULT NG hub_not_same', { args: withHub(hub) });
    untouched(w);
    w.git(hub, 'checkout', '-q', 'HEAD~1');
    writeFileSync(path.join(hub, 'note.txt'), 'scripts と policies の外は見ない\n');
    await go(w, 'RESULT OK', { args: withHub(hub), answers: rules(SKIP) });
    const link = path.join(w.root, 'hub-link');
    symlinkSync(w.repo, link);
    await go(w, 'RESULT OK', { args: withHub(link), answers: rules(SKIP) });
  }));

  test('passphrase が違う・ssh がすぐ終わる', () => withWorld(async (w) => {
    const r = await go(w, 'RESULT NG vps_failed', { answers: rules({ passphrase: 'wrong' }) });
    assert.match(r.out, /ssh \| .*Permission denied/);
    assert.ok(!enabled(w) && !w.has(w.base));
    w.flag('ssh_exit');
    const again = await go(w, 'RESULT NG vps_failed');
    assert.match(again.out, /ssh \| .*Connection refused/);
    assert.equal(w.keychain().length, 2);
  }));

  for (const step of ['intake', 'fix', 'relay']) {
    test(`VPS の ${step} が失敗：Mac は有効にしない・もう一度流せば通る`, () => withWorld(async (w) => {
      w.flag(`fail_${step}`);
      const r = await go(w, 'RESULT NG vps_failed');
      assert.match(r.out, new RegExp(`VPS \\| ${{ intake: '承認の受け口', fix: '決まった直しの鍵', relay: 'n8n の中継' }[step]}：できませんでした`));
      assert.ok(!enabled(w) && !w.has(w.base));
      assert.deepEqual(hubConfig(w).sources[SOURCE].intents, ['status.query', 'note.record']);
      assert.equal(lastJson(w).reason, 'vps_failed');
      w.unflag(`fail_${step}`);
      await go(w, 'RESULT OK');
      assertInstalled(w);
    }));
  }

  test('道具の途中で接続が切れる', () => withWorld(async (w) => {
    w.flag('drop_after_output', 'STEP intake start');
    await go(w, 'RESULT NG vps_failed');
    assert.ok(!enabled(w) && !w.has(w.base));
  }));

  test('API キーを貼っている間に接続が切れる：Mac の側は入り、残りを言う', () => withWorld(async (w) => {
    w.flag('drop_on_input', 'APIKEY ');
    const r = await go(w, 'RESULT OK', { answers: rules({ rotate: '' }) });
    assert.match(r.out, /WARN API キーを渡せませんでした/);
    assertInstalled(w);
  }));

  test('API キーの入力を待つ間に接続が切れる：キーは画面にも file にも出ない', () => withWorld(async (w) => {
    w.flag('drop_after_output', 'DONE screen OK');
    const r = await go(w, 'RESULT OK', { answers: rules({ rotate: '' }) });
    assert.match(r.out, /WARN API キーを渡せませんでした/);
    assert.ok(!/SCREEN off|APIKEY/.test(r.out), r.out);
    assertInstalled(w);
  }));

  test('Duet の鍵の作り直しの頼みで接続が切れる：RESULT NG rotate_failed', () => withWorld(async (w) => {
    w.flag('drop_on_input', 'NEWBOT');
    const r = await go(w, 'RESULT NG rotate_failed', { answers: rules({ wantApi: '' }) });
    assert.match(r.out, /作り直せませんでした/);
    assert.match(r.out, STOPPED);
    assert.ok(!enabled(w));
    assert.deepEqual(hubConfig(w).sources[SOURCE].intents, ['status.query', 'note.record']);
    assert.equal(lastJson(w).reason, 'rotate_failed');
    assert.equal(lastJson(w).paused, 1);
  }));

  test('「常に確認」の問いの間に接続が切れる：止めたままと言う', () => withWorld(async (w) => {
    w.flag('drop_on_input', 'RESUME');
    const r = await go(w, 'RESULT OK', { answers: rules({ wantApi: '' }) });
    assert.match(r.out, /接続が切れたので、承認は止めたまま/);
    assert.equal(lastJson(w).reason, 'paused=1');
    assert.match(r.out, /残り：承認の窓口が止まっています/);
  }));

  test('鍵の作り直しが途中で失敗：次の回は理由を言い、その次で直る', () => withWorld(async (w) => {
    w.flag('fail_newbot');
    const first = await go(w, 'RESULT NG rotate_failed');
    assert.match(first.out, STOPPED);
    assert.ok(!enabled(w));
    w.unflag('fail_newbot');
    const second = await go(w, 'RESULT NG vps_failed');
    assert.match(second.out, /新しい鍵はもう取り出せません/);
    assert.match(second.out, /もう一度流して「今、作り直しますか？」に y/);
    assert.match(second.out, STOPPED);
    assert.equal(lastJson(w).paused, 1);
    await go(w, 'RESULT OK');
    assertInstalled(w);
  }));

  test('入れた後に実行役が答えない：sudoers は消える', () => withWorld(async (w) => {
    w.flag('fixer_silent');
    const r = await go(w, 'RESULT NG fixer_not_answering', { answers: rules(SKIP) });
    assert.ok(!enabled(w) && !w.has(`${w.sudoers}.new`));
    assert.match(r.out, /もう一度 Mac の password を聞きます/);
    assert.equal(w.has(path.join(w.F, 'ticket')), false, 'sudo の印が残っている');
  }));

  test('外すための password が通らない：消す 1 行を言う', () => withWorld(async (w) => {
    w.flag('fixer_silent');
    w.flag('sudo_refuse_again');
    const r = await go(w, 'RESULT NG fixer_not_answering', { answers: rules(SKIP) });
    assert.ok(enabled(w));
    assert.ok(r.out.includes(`sudo rm ${w.sudoers}`), r.out);
    assert.ok(!r.out.includes('実行役は有効にしていません'));
  }));

  for (const flag of ['too_much', 'secrets_readable']) {
    test(`許しすぎ（${flag}）：sudoers は消える`, () => withWorld(async (w) => {
      w.flag(flag);
      await go(w, 'RESULT NG too_much_allowed', { answers: rules(SKIP) });
      assert.ok(!enabled(w));
      assert.deepEqual(hubConfig(w).sources[SOURCE].intents, ['status.query', 'note.record']);
    }));
  }

  test('VPS の様子が読めない：入るが WARN', () => withWorld(async (w) => {
    w.flag('vps_unreadable');
    const r = await go(w, 'RESULT OK', { answers: rules(SKIP) });
    assert.match(r.out, /WARN 直しの鍵で VPS の様子が読めませんでした（失敗。記号 \S+）/);
    assert.match(r.out, /まだ残っていること[\s\S]*残り：直しの鍵で VPS の様子が読めていません/);
    assert.match(lastJson(w).vps, /^check_/);
    w.unflag('vps_unreadable');
    w.flag('vps_verdict', 'blocked');
    const second = await go(w, 'RESULT OK', { answers: rules(SKIP) });
    assert.match(second.out, /n8n：動いているが、通信がさえぎられている/);
    assert.match(second.out, /残り：n8n の様子が正常ではありません/);
  }));

  test('commit していない変更・kit の変更：何も変えない', () => withWorld(async (w) => {
    writeFileSync(path.join(w.repo, 'scripts', 'extra.mjs'), '\n');
    await go(w, 'RESULT NG uncommitted_changes');
    untouched(w);
    w.commit(w.repo, 'scripts/extra.mjs', '\n');
    await go(w, 'RESULT NG repo_not_latest');   // commit しただけで push していない
    w.git(w.repo, 'push', '-q', 'origin', 'master');
    writeFileSync(path.join(w.kit, 'note.txt'), 'x\n');
    await go(w, 'RESULT NG kit_uncommitted');
    untouched(w);
  }));

  test('GitHub より古い：何も変えない', () => withWorld(async (w) => {
    w.commit(w.repo, 'scripts/newer.mjs', '\n');
    w.git(w.repo, 'push', '-q', 'origin', 'master');
    w.git(w.repo, 'checkout', '-q', '-B', 'master', 'HEAD~1');
    await go(w, 'RESULT NG repo_not_latest');
    untouched(w);
  }));

  test('Keychain の鍵が消せない：実行役は有効にしない（前の回の sudoers も外す）', () => withWorld(async (w) => {
    await go(w, 'RESULT OK', { answers: rules(SKIP) });
    writeFileSync(path.join(w.F, 'keychain', `E-NEXUS_edl_task-intake-bot-${SOURCE}`), 'old-bot-key-in-keychain\n');
    w.flag('keychain_stuck');
    await go(w, 'RESULT NG bot_key_left', { answers: rules(SKIP) });
    assert.ok(!enabled(w));
  }));

  test('「常に確認」に N：承認は止めたまま・次の回にまた聞く', () => withWorld(async (w) => {
    const first = await go(w, 'RESULT OK', { answers: rules({ confirm: 'n' }) });
    assert.match(first.out, /残り：承認の窓口が止まっています/);
    assertInstalled(w, { paused: 1 });
    const second = await go(w, 'RESULT OK', { answers: rules({ ...SKIP, confirm: '' }) });
    assert.match(second.out, /前の回から、承認の窓口が止まっています/);
    assertInstalled(w, { paused: 1 });
    const third = await go(w, 'RESULT OK', { answers: rules(SKIP) });
    assert.match(third.out, /承認の窓口を開けました/);
    assertInstalled(w, { paused: 0 });
  }));

  test('--uninstall：Mac の側だけ外す', () => withWorld(async (w) => {
    await go(w, 'RESULT OK');
    const args = ['--uninstall', '--config', w.config, '--source', SOURCE, '--state', w.state];
    await go(w, 'RESULT NG cancelled', { args, answers: rules({ remove: '' }) });
    assert.ok(enabled(w));
    await go(w, 'RESULT OK', { args });
    assert.ok(!enabled(w) && !w.has(w.base) && !w.has(`${w.base}.prev`));
    assert.ok(w.has(path.join(w.fixHome, 'secrets', 'id_ed25519')), '鍵は残す');
    const c = hubConfig(w);
    assert.deepEqual(c.sources[SOURCE].intents, ['status.query', 'note.record']);
    assert.equal(c.fix, undefined);
  }));

  test('sudo が通らない・dscl が断る', () => withWorld(async (w) => {
    w.flag('sudo_refuse');
    await go(w, 'RESULT NG sudo_failed');
    untouched(w);
    w.unflag('sudo_refuse');
    w.flag('dscl_refuse');
    const r = await go(w, 'RESULT NG user_failed');
    assert.match(r.out, /コンピュータを管理する/);
    assert.ok(!enabled(w) && !/^ssh /m.test(w.calls()));
  }));

  test('n8n の画面の port が使われている：画面を開かず、キーも聞かない', () => withWorld(async (w) => {
    w.flag('port_busy');
    const r = await go(w, 'RESULT OK', { answers: rules({ rotate: '' }) });
    assert.match(r.out, /別の物が使っている/);
    assert.ok(!/^open http:/m.test(w.calls()));
  }));

  test('秘密を貼る所で Ctrl-C：端末は元に戻り、何も変えない', () => withWorld(async (w) => {
    await go(w, 'RESULT NG interrupted', { answers: rules({ cfId: '<INT>' }) });
    untouched(w);
    assert.equal(lastJson(w).reason, 'interrupted');
  }));

  test('API キーを貼る所で Ctrl-C：接続も裏の process も残らない', () => withWorld(async (w) => {
    await go(w, 'RESULT NG interrupted', { answers: rules({ api: '<INT>' }) });
    assert.ok(!enabled(w));
  }));

  test('引数が途中で切れた 1 行は、回り続けずに NG。相対の path も使える', () => withWorld(async (w) => {
    const cut = await run(w, { args: [...defaultArgs(w).slice(0, -1)], timeout: 20 });
    assert.ok(cut.eof);
    assert.equal(cut.result, 'RESULT NG usage', cut.out);
    const rel = defaultArgs(w).map((a) => (a.startsWith(`${w.root}/`) ? a.slice(w.root.length + 1) : a));
    await go(w, 'RESULT OK', { args: rel, answers: rules(SKIP) });
    assert.equal(hubConfig(w).fix.kit_dir, w.kit);
  }));

  test('本物の電話 AI の kit で実行役を組み立てて通す', { skip: REAL_KIT ? false : 'kit の clone が無い' }, () => withWorld(async (w) => {
    await go(w, 'RESULT OK');
    assertInstalled(w);
    assert.ok(w.has(path.join(w.base, 'app/kit/n8n/scripts/lib/fixer-api.mjs')));
    assert.notEqual(lastJson(w).phone, 'phone_not_configured');
  }, { kit: REAL_KIT }));

  test('VPS へ写す物だけで、VPS の道具の読み込みが足りる', async () => {
    const { execFileSync } = await import('node:child_process');
    const setup = (await import('node:fs')).readFileSync(path.join(REPO, 'deploy/macos/fixer/setup.sh'), 'utf8');
    const paths = /git -C "\$\{REPO\}" archive --format=tar\.gz "\$\{HEAD_SHA\}" (.+?) >/.exec(setup)[1].split(' ');
    const sent = paths.flatMap((p) => execFileSync('find', [path.join(REPO, p), '-type', 'f']).toString().trim().split('\n'));
    for (const file of sent.filter((f) => f.endsWith('.mjs'))) {
      for (const [, dep] of (await import('node:fs')).readFileSync(file, 'utf8').matchAll(/from\s+'(\.[^']+)'/g)) assert.ok(sent.includes(path.resolve(path.dirname(file), dep)), `${file} -> ${dep}`);
    }
  });
});
