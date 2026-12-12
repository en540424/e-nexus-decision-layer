/**
 * Google Drive の資格情報を Keychain から読む（2026-12-12）。service：E-NEXUS/edl/<name>・account：e-nexus（Dropbox と同じ）。
 * role：'read'（drive.readonly）・'write'（drive.file・成果物の保存だけ）。役ごとに別の refresh token（読む資格情報で書けない・書く資格情報で原本を読めない）。
 * 値は表示しない・引数に置かない。client_id と refresh_token が無い＝その役は未接続（not_configured）。client_secret は任意
 */
import { readKeychainValue } from '../dropbox/keychain.mjs';
import { GDRIVE_KEYCHAIN_NAMES } from './client.mjs';
import { GDRIVE_WRITE_KEYCHAIN_NAMES } from './writer.mjs';

export const KEYCHAIN_BY_ROLE = Object.freeze({ read: GDRIVE_KEYCHAIN_NAMES, write: GDRIVE_WRITE_KEYCHAIN_NAMES });

export function gdriveCredentials(opts, role = 'read') {
  const names = KEYCHAIN_BY_ROLE[role];
  if (!names) return null;
  const clientId = readKeychainValue(names.clientId, opts);
  const refreshToken = clientId ? readKeychainValue(names.refreshToken, opts) : null;
  if (!clientId || !refreshToken) return null;
  const clientSecret = readKeychainValue(names.clientSecret, opts);
  return { clientId, refreshToken, ...(clientSecret ? { clientSecret } : {}) };
}
