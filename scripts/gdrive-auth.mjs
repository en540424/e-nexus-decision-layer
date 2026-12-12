#!/usr/bin/env node
/**
 * Google Drive の資格情報を Keychain に入れる（2026-12-12）。**Human が Mac の Terminal で 1 回**（ブラウザで Google に login して許可する）。
 * 役は 2 つ・別々の refresh token：read＝drive.readonly（原本を読むだけ）／write＝drive.file（app が作った成果物だけを作る・原本は見えない）
 *
 *   node scripts/gdrive-auth.mjs                 … client ID と client secret を 1 回聞き（画面に出さない）、read → write の順にブラウザで許可（2 回）→ Keychain に保存
 *   node scripts/gdrive-auth.mjs --role read     … read だけ（write も同じ）
 *   node scripts/gdrive-auth.mjs --status        … Keychain に項目が在るかだけを出す（値は出さない）
 *   node scripts/gdrive-auth.mjs --client-json-read <file> --client-json-write <file>
 *                                                … Google Cloud から落とした Desktop app の JSON から読む（貼り付けなし・Claude Code が実行できる。値は画面に出さない）
 *
 * 守り：
 *   - 役ごとに 1 つの scope だけを求める。Google が返した scope にそれ以外が 1 つでも在れば保存しない（gdrive_scope_too_broad）
 *   - PKCE（S256）・state の照合・戻り先は 127.0.0.1 の一時の port だけ（Google の Desktop app の loopback の方式）
 *   - 値（client ID・client secret・refresh token）は画面・引数・log に出さない。Keychain へは security -i の標準入力で入れる（dropbox-auth と同じ）
 * 保存先：Keychain（service E-NEXUS/edl/gdrive-<read|write>-client-id・-client-secret・-refresh-token・account e-nexus）
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { storeKeychain } from './dropbox-auth.mjs';
import { readKeychainValue } from './lib/dropbox/keychain.mjs';
import { checkGrantedScope, createGdrive, GDRIVE_SCOPE } from './lib/gdrive/client.mjs';
import { gdriveCredentials, KEYCHAIN_BY_ROLE } from './lib/gdrive/keychain.mjs';
import { checkWriteScope, createGdriveWriter, GDRIVE_WRITE_SCOPE } from './lib/gdrive/writer.mjs';

export { checkGrantedScope };
export const SCOPE_BY_ROLE = Object.freeze({ read: GDRIVE_SCOPE, write: GDRIVE_WRITE_SCOPE });
/** 役ごとの scope の確かめ（null＝よい） */
export const checkGrantedScopeFor = (role, scopeText) => (role === 'write' ? checkWriteScope(scopeText) : checkGrantedScope(scopeText));
export const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export function pkce(rand = randomBytes) {
  const verifier = b64url(rand(48));
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
}
/** 許可を求める URL（役の scope 1 つだけ・offline＝refresh token・consent＝毎回 refresh token を出させる） */
export function authorizeUrl({ clientId, challenge, redirectUri, state, role = 'read' }) {
  if (!SCOPE_BY_ROLE[role]) throw new Error('bad_role');
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPE_BY_ROLE[role], access_type: 'offline', prompt: 'consent', code_challenge: challenge, code_challenge_method: 'S256', state });
  return `${AUTH_URL}?${q}`;
}
export const CLIENT_ID_RE = /^[0-9]{6,30}-[a-z0-9]{10,64}\.apps\.googleusercontent\.com$/;
const VALUE_RE = /^[A-Za-z0-9._~+/=-]{8,512}$/;

/** Google Cloud の「デスクトップ アプリ」の JSON（{installed:{client_id,client_secret}}）から読む。形が違えば null（値は出さない） */
export function loadClientJson(file, { readFile = (p) => fs.readFileSync(p, 'utf8') } = {}) {
  let j;
  try { j = JSON.parse(readFile(file)); } catch { return null; }
  const c = j?.installed;
  if (!c || typeof c.client_id !== 'string' || typeof c.client_secret !== 'string') return null;
  if (!CLIENT_ID_RE.test(c.client_id) || !VALUE_RE.test(c.client_secret)) return null;
  return { clientId: c.client_id, clientSecret: c.client_secret };
}

/** Terminal で入力を受ける（hidden：入力の文字を画面に出さない） */
async function ask(prompt, { hidden = false } = {}) {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) spawnSync('/bin/stty', ['-echo'], { stdio: 'inherit' });
  try { return (await rl.question(prompt)).trim(); } finally {
    if (hidden) { spawnSync('/bin/stty', ['echo'], { stdio: 'inherit' }); process.stdout.write('\n'); }
    rl.close();
  }
}

/** 127.0.0.1 の一時の port で、Google からの戻り（?code&state）を 1 回だけ待つ */
function waitForCode(expectState, { timeoutMs = 5 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname !== '/') { res.writeHead(404).end(); return; }
      const done = (ok, msg) => { res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' }); res.end(`<p>${msg}</p>`); };
      if (u.searchParams.get('state') !== expectState) { done(false, 'state が一致しません。もう一度やり直してください。'); return; }
      if (u.searchParams.get('error')) { done(false, '許可されませんでした。Terminal に戻ってください。'); finish(new Error('access_denied')); return; }
      const code = u.searchParams.get('code');
      if (!code) { done(false, 'code がありません。'); return; }
      done(true, '受け取りました。Terminal に戻ってください（このタブは閉じてかまいません）。');
      finish(null, code);
    });
    let timer = null;
    const finish = (err, code) => { clearTimeout(timer); server.close(); if (err) reject(err); else resolve(code); };
    server.listen(0, '127.0.0.1', () => {
      timer = setTimeout(() => finish(new Error('timeout')), timeoutMs);
      resolve.port = server.address().port;
      server.emit('ready', server.address().port);
    });
    waitForCode.server = server;
  });
}

async function exchange({ clientId, clientSecret, code, verifier, redirectUri }) {
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, code_verifier: verifier });
  const res = await fetch(TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
  let j = null;
  try { j = await res.json(); } catch { /* 空 */ }
  return { ok: res.ok, status: res.status, j };
}

function status() {
  for (const [role, names] of Object.entries(KEYCHAIN_BY_ROLE)) for (const [k, n] of Object.entries(names)) console.log(`${role.padEnd(6)}${k.padEnd(13)} ${readKeychainValue(n) ? 'あり' : 'なし'}`);
}

/** 1 つの役の許可を取り、Keychain に入れる。成功なら true（値は出さない） */
async function authorizeRole(role, { clientId, clientSecret }) {
  const what = role === 'read' ? '読み取り（原本を読むだけ・drive.readonly）' : '成果物の保存（この道具が作った物だけ・drive.file）';
  console.log(`\n【${role === 'read' ? '1' : '2'}】${what} の許可を取ります。`);
  const { verifier, challenge } = pkce();
  const state = b64url(randomBytes(24));
  const waiting = waitForCode(state);
  const port = await new Promise((r) => waitForCode.server.once('ready', r));
  const redirectUri = `http://127.0.0.1:${port}`;
  const url = authorizeUrl({ clientId, challenge, redirectUri, state, role });
  // URL には client ID が入るので、ブラウザが開かなかった時だけ出す
  console.log('ブラウザで Google の画面を開きます。「許可」を押してください。');
  const opened = spawnSync('/usr/bin/open', [url], { stdio: 'ignore' });
  if (opened.status !== 0) { console.log('ブラウザが開きませんでした。次の URL を Safari か Chrome に貼ってください：'); console.log(url); }
  let code;
  try { code = await waiting; } catch (e) { console.error(`止まりました：${e.message === 'timeout' ? '5 分以内に許可されませんでした' : '許可されませんでした'}。この役は保存していません。`); return false; }
  const t = await exchange({ clientId, clientSecret, code, verifier, redirectUri });
  if (!t.ok || typeof t.j?.refresh_token !== 'string') { console.error(`token を受け取れませんでした（HTTP ${t.status}・${String(t.j?.error ?? '').slice(0, 40)}）。この役は保存していません。`); return false; }
  const bad = checkGrantedScopeFor(role, t.j.scope);
  if (bad) { console.error(`許可された範囲が、求めた 1 つだけではありません（${bad}）。この役は保存していません。Google の画面でアプリのアクセスを外してから、やり直してください。`); return false; }
  const names = KEYCHAIN_BY_ROLE[role];
  const saved = [storeKeychain(names.clientId, clientId), storeKeychain(names.clientSecret, clientSecret), storeKeychain(names.refreshToken, t.j.refresh_token)];
  if (saved.some((x) => !x)) { console.error('Keychain に保存できませんでした（一部だけ保存された可能性があります。--status で確かめてください）。'); return false; }
  const c = gdriveCredentials(undefined, role);
  if (!c) { console.error('保存した値を読めませんでした。'); return false; }
  if (role === 'read') {
    const top = await createGdrive({ credentials: c }).children('root');
    console.log(`保存しました。My Drive の一番上の項目：${top.items.length} 件（名前は出していません）。`);
  } else {
    const mine = await createGdriveWriter({ credentials: c }).findByApp('enexus_area', 'root');
    console.log(`保存しました。この道具が作った成果物の folder：${mine.length} 個（初めてなら 0。最初の保存の時に作ります）。`);
  }
  return true;
}

async function main() {
  if (process.platform !== 'darwin') { console.error('Mac（Keychain）でだけ動きます'); process.exit(2); }
  if (process.argv.includes('--status')) { status(); return; }
  const ri = process.argv.indexOf('--role');
  const roles = ri >= 0 ? [process.argv[ri + 1]] : ['read', 'write'];
  if (roles.some((r) => !SCOPE_BY_ROLE[r])) { console.error('--role は read か write'); process.exit(2); }
  console.log('Google Drive の接続を作ります（読み取り＝drive.readonly と、成果物の保存＝drive.file）。値は画面に出しません。');
  const argOf = (k) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : null; };
  const jr = argOf('--client-json-read');
  const jw = argOf('--client-json-write');
  if (jr || jw) {
    const fromJson = { read: jr ? loadClientJson(jr) : null, write: jw ? loadClientJson(jw) : null };
    const missing = roles.filter((r) => !fromJson[r]);
    if (missing.length) { console.error(`JSON を読めませんでした（${missing.join('・')}）。Desktop app の JSON か確かめてください。保存していません。`); process.exit(1); }
    if (fromJson.read && fromJson.write && fromJson.read.clientId === fromJson.write.clientId) { console.error('読み取り用と保存用が同じクライアントです。別のクライアントの JSON を渡してください。保存していません。'); process.exit(1); }
    const results = [];
    for (const role of roles) results.push(await authorizeRole(role, fromJson[role]));
    console.log(`\n結果：${roles.map((r, i) => `${r}＝${results[i] ? '保存した' : '保存していない'}`).join('・')}`);
    if (results.some((x) => !x)) process.exit(1);
    return;
  }
  const clientId = await ask('クライアント ID（…apps.googleusercontent.com）を貼って Enter（画面には出ません）: ', { hidden: true });
  if (!CLIENT_ID_RE.test(clientId)) { console.error('クライアント ID の形が違います（…apps.googleusercontent.com で終わる値）。保存していません。'); process.exit(1); }
  const clientSecret = await ask('クライアント シークレット（GOCSPX-…）を貼って Enter（画面には出ません）: ', { hidden: true });
  if (!VALUE_RE.test(clientSecret)) { console.error('クライアント シークレットの形が違います。保存していません。'); process.exit(1); }
  // 書く役（drive.file）は別のクライアントを勧める（Fable 監査：同じクライアントだと許可の範囲が合わさって返る恐れ・取り消しも両方まとめて）。同じでよければ空のまま Enter
  const creds = { read: { clientId, clientSecret }, write: { clientId, clientSecret } };
  if (roles.includes('write') && roles.length > 1) {
    const wid = await ask('成果物の保存用のクライアント ID（読み取りと同じなら何も入れずに Enter・画面には出ません）: ', { hidden: true });
    if (wid) {
      if (!CLIENT_ID_RE.test(wid)) { console.error('保存用のクライアント ID の形が違います。保存していません。'); process.exit(1); }
      const wsec = await ask('成果物の保存用のクライアント シークレット（画面には出ません）: ', { hidden: true });
      if (!VALUE_RE.test(wsec)) { console.error('保存用のクライアント シークレットの形が違います。保存していません。'); process.exit(1); }
      creds.write = { clientId: wid, clientSecret: wsec };
    }
  }
  const results = [];
  for (const role of roles) results.push(await authorizeRole(role, creds[role]));
  console.log(`\n結果：${roles.map((r, i) => `${r}＝${results[i] ? '保存した' : '保存していない'}`).join('・')}`);
  if (results.some((x) => !x)) process.exit(1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().catch((e) => { console.error(`止まりました：${String(e?.code ?? e?.message ?? 'error').slice(0, 60)}`); process.exit(1); });
