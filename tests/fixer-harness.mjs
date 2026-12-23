/** 試験だけ：置き場の引数を差し替えて、本物の main と同じ関数を別 process で動かす（本番の入口は env や stdin から置き場を受けない） */
import { readFileSync } from 'node:fs';
import { main } from '../scripts/fixer-op.mjs';
import { relayFetch } from './fixer-helpers.mjs';

const [cfgPath, ...argv] = process.argv.slice(2);
if (cfgPath) {
  const { relayFile, ...cfg } = JSON.parse(readFileSync(cfgPath, 'utf8'));
  await main({ ...cfg, fetchImpl: relayFetch(relayFile) }, argv);
}
