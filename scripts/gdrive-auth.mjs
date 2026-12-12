#!/usr/bin/env node
/**
 * Google Drive の読みの資格情報を Keychain に入れる（2026-12-12）。**Human が Mac の Terminal で 1 回**（ブラウザで Google に login して許可する）。
 *
 *   node scripts/gdrive-auth.mjs            … client ID と client secret を聞き（画面に出さない）、ブラウザで許可 → Keychain に保存 → 一番上の件数だけ出す
 *   node scripts/gdrive-auth.mjs --status   … Keychain に 3 つの項目が在るかだけを出す（値は出さない）
 *
 * 守り：
 *   - scope は drive.readonly だけを求める。Google が返した scope にそれ以外が 1 つでも在れば保存しない（gdrive_scope_too_broad）
 *   - PKCE（S256）・state の照合・戻り先は 127.0.0.1 の一時の port だけ（Google の Desktop app の loopback の方式）
 *   - 値（client ID・client secret・refresh token）は画面・引数・log に出さない。Keychain へは security -i の標準入力で入れる（dropbox-auth と同じ）
 * 保存先：Keychain（service E-NEXUS/edl/gdrive-read-client-id・-client-secret・-refresh-token・account e-nexus）
 */
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { storeKeychain } from './dropbox-auth.mjs';
import { readKeychainValue } from './lib/dropbox/keychain.mjs';
import { checkGrantedScope, createGdrive, GDRIVE_KEYCHAIN_NAMES, GDRIVE_SCOPE } from './lib/gdrive/client.mjs';
import { gdriveCredentials } from './lib/gdrive/keychain.mjs';

export { checkGrantedScope };
export const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export function pkce(rand = randomBytes) {
  const verifier = b64url(rand(48));
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
}
/** 許可を求める URL（drive.readonly だけ・offline＝refresh token・consent＝毎回 refresh token を出させる） */
export function authorizeUrl({ clientId, challenge, redirectUri, state }) {
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: GDRIVE_SCOPE, access_type: 'offline', prompt: 'consent', code_challenge: challenge, code_challenge_method: 'S256', state });
  return `${AUTH_URL}?${q}`;
}
export const CLIENT_ID_RE = /^[0-9]{6,30}-[a-z0-9]{10,64}\.apps\.googleusercontent\.com$/;
const VALUE_RE = /^[A-Za-z0-9._~+/=-]{8,512}$/;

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
  for (const [k, n] of Object.entries(GDRIVE_KEYCHAIN_NAMES)) console.log(`${k.padEnd(13)} ${readKeychainValue(n) ? 'あり' : 'なし'}`);
}

async function main() {
  if (process.platform !== 'darwin') { console.error('Mac（Keychain）でだけ動きます'); process.exit(2); }
  if (process.argv.includes('--status')) { status(); return; }
  console.log('Google Drive（読み取り専用・drive.readonly）の接続を作ります。値は画面に出しません。');
  const clientId = await ask('クライアント ID（…apps.googleusercontent.com）を貼って Enter（画面には出ません）: ', { hidden: true });
  if (!CLIENT_ID_RE.test(clientId)) { console.error('クライアント ID の形が違います（…apps.googleusercontent.com で終わる値）。保存していません。'); process.exit(1); }
  const clientSecret = await ask('クライアント シークレット（GOCSPX-…）を貼って Enter（画面には出ません）: ', { hidden: true });
  if (!VALUE_RE.test(clientSecret)) { console.error('クライアント シークレットの形が違います。保存していません。'); process.exit(1); }
  const { verifier, challenge } = pkce();
  const state = b64url(randomBytes(24));
  const waiting = waitForCode(state);
  const port = await new Promise((r) => waitForCode.server.once('ready', r));
  const redirectUri = `http://127.0.0.1:${port}`;
  const url = authorizeUrl({ clientId, challenge, redirectUri, state });
  console.log('ブラウザで Google の画面を開きます。開かない時は、次の URL を Safari か Chrome に貼ってください：');
  console.log(url);
  spawnSync('/usr/bin/open', [url], { stdio: 'ignore' });
  let code;
  try { code = await waiting; } catch (e) { console.error(`止まりました：${e.message === 'timeout' ? '5 分以内に許可されませんでした' : '許可されませんでした'}。保存していません。`); process.exit(1); }
  const t = await exchange({ clientId, clientSecret, code, verifier, redirectUri });
  if (!t.ok || typeof t.j?.refresh_token !== 'string') { console.error(`token を受け取れませんでした（HTTP ${t.status}・${String(t.j?.error ?? '').slice(0, 40)}）。保存していません。`); process.exit(1); }
  const bad = checkGrantedScope(t.j.scope);
  if (bad) { console.error(`許可された範囲が drive.readonly だけではありません（${bad}）。保存していません。Google の画面でアプリのアクセスを外してから、やり直してください。`); process.exit(1); }
  const saved = [
    storeKeychain(GDRIVE_KEYCHAIN_NAMES.clientId, clientId),
    storeKeychain(GDRIVE_KEYCHAIN_NAMES.clientSecret, clientSecret),
    storeKeychain(GDRIVE_KEYCHAIN_NAMES.refreshToken, t.j.refresh_token),
  ];
  if (saved.some((x) => !x)) { console.error('Keychain に保存できませんでした（一部だけ保存された可能性があります。--status で確かめてください）。'); process.exit(1); }
  const c = gdriveCredentials();
  if (!c) { console.error('保存した値を読めませんでした。'); process.exit(1); }
  const top = await createGdrive({ credentials: c }).children('root');
  console.log(`保存しました。My Drive の一番上の項目：${top.items.length} 件（名前は出していません）。`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().catch((e) => { console.error(`止まりました：${String(e?.code ?? e?.message ?? 'error').slice(0, 60)}`); process.exit(1); });
