/**
 * モデルの終了の見張りの最後の結果を Duet の状況のまとめに出す形（2026-12-23）。読むだけ。
 * config.models = { state: "<mac-runtime-state の絶対 path>" } が無ければ出さない。attention は、えんさんに伝える事だけ（そのまま読める日本語）
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { daysLeft, levelOf } from './evaluate.mjs';

const STALE_MIN = 3 * 24 * 60;
const MAX_BYTES = 3000;
const read = (p) => { try { const j = JSON.parse(readFileSync(p, 'utf8')); return j && typeof j === 'object' && !Array.isArray(j) ? j : null; } catch { return null; } };
const age = (at, now) => { const t = Date.parse(at ?? ''); return Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 60_000)) : null; };
const str = (s, max) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, max) : '');
const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') : []);

const SOURCE_NAME = { openai: 'OpenAI', anthropic: 'Anthropic', elevenlabs: 'ElevenLabs' };

function sentence(f, days) {
  const who = `${str(f.used_by, 40)}（${str(f.role, 4)}）で使っている ${str(f.model, 60)}`;
  const head = days <= 0 ? `${who} は ${f.shutdown_date} に終了しました。今は失敗するはずです` : `${who} が ${f.shutdown_date}（あと ${days} 日）に終わります`;
  const c = list(f.candidates)[0];
  if (!c) return `${head}。後継の候補はまだ分かりません`;
  // いちばん勧める案に倍率が無い時は、倍率の分かる別の案も 1 つ添える
  const other = typeof c.price_ratio === 'number' ? null : list(f.candidates).find((x) => typeof x.price_ratio === 'number');
  const rebuild = /^大きい/.test(other?.api_change ?? '') ? '（作り直しも要る）' : '';
  const also = other ? `別の案の ${str(other.id, 60)} は今の約 ${Math.round(other.price_ratio * 10) / 10} 倍の料金${rebuild}。` : '';
  return `${head}。候補：${str(c.label, 60)}（${str(c.price_note, 60)}）。${also}切り替えは承認の後です`;
}

export function modelsView(config, now = Date.now()) {
  const st = config?.models?.state;
  if (typeof st !== 'string' || !st.startsWith('/')) return undefined;
  const how_to_read = 'attention = tell the human these lines as they are. Nothing is switched without approval. unwatched = no official retirement list exists for these models.';
  const s = read(path.join(st, 'model-watch', 'status.json'));
  if (!s) return { status: 'not_run_yet', checked_at: null, age_min: null, watching: 0, attention: [], findings: [], how_to_read };
  const attention = [];
  const findings = list(s.findings).filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f.shutdown_date)).map((f) => ({ f, days: daysLeft(f.shutdown_date, now) }));
  for (const { f, days } of findings) attention.push(sentence(f, days));
  const a = age(s.at, now);
  const okAge = age(s.last_ok_at ?? s.first_at, now);
  if (a !== null && a > STALE_MIN) attention.push('モデルの終了の見張りが 3 日以上動いていません');
  const broken = list(s.problems).filter((p) => Number(p.runs) > 2);
  const names = [...new Set(broken.map((p) => SOURCE_NAME[String(p.source).split('_')[0]] ?? '公式'))];
  if (names.length) attention.push(`モデルの終了の見張り：${names.join('・')} の公式ページを続けて読めていません。その分は見張れていないので、Claude Code に直してもらってください`);
  else if (okAge !== null && okAge > STALE_MIN && !(a > STALE_MIN)) attention.push('モデルの終了の見張り：3 日以上、全部は確かめられていません');
  const out = {
    checked_at: str(s.at, 30), age_min: a, watching: Number.isInteger(s.watching) ? s.watching : 0,
    attention,
    findings: findings.map(({ f, days }) => ({ model: str(f.model, 60), role: str(f.role, 4), date: f.shutdown_date, days_left: days, level: levelOf(days) })),
    unwatched: list(s.unwatched).slice(0, 5).map((u) => str(u.model, 60)),
    how_to_read,
  };
  // 状況のまとめは小さく保つ：近い順に残し、削った分は数で言う
  const size = () => Buffer.byteLength(JSON.stringify(out));
  while (size() > MAX_BYTES && out.findings.length > 3) out.findings.pop();
  let cut = 0;
  while (size() > MAX_BYTES - 80 && out.attention.length > 1) {
    // 見張り自体の不具合の文（最後）は残す
    const i = Math.max(0, out.attention.findLastIndex((x) => !x.startsWith('モデルの終了の見張り')));
    out.attention.splice(i, 1);
    cut += 1;
  }
  if (cut) out.attention.push(`ほかに ${cut} 件あります（scripts/model-watch.mjs show）`);
  return out;
}
