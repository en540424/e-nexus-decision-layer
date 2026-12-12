/**
 * Google Drive の読みの資格情報を Keychain から読む（2026-12-12）。service：E-NEXUS/edl/<name>・account：e-nexus（Dropbox と同じ）。
 * 値は表示しない・引数に置かない。client_id と refresh_token が無い＝未接続（not_configured）。client_secret は任意（Desktop app の PKCE では省略できる）。
 */
import { readKeychainValue } from '../dropbox/keychain.mjs';
import { GDRIVE_KEYCHAIN_NAMES } from './client.mjs';

export function gdriveCredentials(opts) {
  const clientId = readKeychainValue(GDRIVE_KEYCHAIN_NAMES.clientId, opts);
  const refreshToken = clientId ? readKeychainValue(GDRIVE_KEYCHAIN_NAMES.refreshToken, opts) : null;
  if (!clientId || !refreshToken) return null;
  const clientSecret = readKeychainValue(GDRIVE_KEYCHAIN_NAMES.clientSecret, opts);
  return { clientId, refreshToken, ...(clientSecret ? { clientSecret } : {}) };
}
