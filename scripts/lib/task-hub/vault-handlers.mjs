/**
 * Vault を読む handler（2026-12-07・docs/vault-read.md）。読むだけ・書かない・AI を使わない。
 *   vault.search：file 名・見出し・本文の語で探す／vault.read：1 文書の必要な部分（見出しか行から）／vault.recent：最近の更新（commit）
 * 範囲は local の config.vault（area × business）と reader.mjs の下限の除外。config.vault が無ければ想定内の vault_not_configured（休眠）。
 * group 'vault'：git の障害などの想定外の失敗は Vault の機能だけを止める（Task Hub 全体の PAUSE にしない・runner の機能ごとの回路遮断）
 */
import { readVault, recentVault, searchVault, validateVaultConfig, VaultError } from '../vault/reader.mjs';
import { fail } from './handler-error.mjs';
import { MAX_BODY_BYTES } from './wire.mjs';

const attempt = (store) => store.path('vault-fetch.attempt');

function guard(fn) {
  return ({ task, store, config, now }) => {
    if (!config.vault) throw fail('vault_not_configured', { expected: true });
    try { validateVaultConfig(config.vault, config.businesses); } catch { throw fail('vault_config_invalid', { expected: true }); }
    let result;
    try {
      result = fn({ v: config.vault, business: task.business, params: task.params ?? {}, now, attemptFile: attempt(store) });
    } catch (e) {
      if (e instanceof VaultError) throw fail(e.code, { expected: e.expected, retryable: !e.expected });
      throw fail('vault_unavailable', { retryable: true });
    }
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_BODY_BYTES - 1024) throw fail('result_too_large', { expected: true });
    return { result };
  };
}

export const VAULT_HANDLERS = Object.freeze({
  'vault.search': { resumable: true, group: 'vault', run: guard(({ v, business, params, now, attemptFile }) => searchVault({ v, business, query: params.query, area: params.area ?? null, limit: params.limit ?? 8, now, attemptFile })) },
  'vault.read': { resumable: true, group: 'vault', run: guard(({ v, business, params, now, attemptFile }) => readVault({ v, business, path: params.path, heading: params.heading ?? null, fromLine: params.from_line ?? 1, now, attemptFile })) },
  'vault.recent': { resumable: true, group: 'vault', run: guard(({ v, business, params, now, attemptFile }) => recentVault({ v, business, area: params.area ?? null, days: params.days ?? 7, limit: params.limit ?? 15, now, attemptFile })) },
});
