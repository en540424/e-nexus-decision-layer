/**
 * 電話 AI の道（docs/repair.md §7）。n8n の手前の中継だけに話す。kit の engine は root 所有の固定した写し（app/kit）を読む。
 * n8n の API キーは中継が持つので、Mac からは渡さない（relay: true）。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadPhoneConfig } from './env.mjs';
import { fail } from './util.mjs';

export const phoneAvailable = (deps) => existsSync(join(deps.kitDir, 'n8n/scripts/lib/fixer-api.mjs'));

export async function loadPhone(deps, { write = false } = {}) {
  if (!phoneAvailable(deps)) fail('phone_not_configured');
  const config = loadPhoneConfig(deps);
  const lib = (name) => import(pathToFileURL(join(deps.kitDir, 'n8n/scripts/lib', name)).href);
  const [engine, client] = await Promise.all([lib('fixer-api.mjs'), lib('api.mjs')]);
  // 中継の先は決まった 1 つ。転送は kit の client が追わない（redirect: 'manual'）。ここでも重ねて指定する
  const fetchImpl = (url, init) => deps.fetchImpl(url, { ...init, redirect: 'manual', ...(deps.signal ? { signal: AbortSignal.any([init?.signal, deps.signal].filter(Boolean)) } : {}) });
  const api = client.createApi({ baseUrl: config.url, headers: config.headers, relay: true, allowWrite: write, fetchImpl });
  return { engine, api, allow: { workflowNames: config.workflowNames } };
}
