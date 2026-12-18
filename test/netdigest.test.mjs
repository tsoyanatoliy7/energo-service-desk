import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './fake.mjs';
import { ensureSchema } from '../src/db.mjs';
import { TECH_SCHEMA, TECH_MIGRATIONS } from '../src/tech.mjs';
import { networkDigest, sendNetworkDigest, windows } from '../src/netdigest.mjs';

const NOW = Date.parse('2026-12-18T04:00:00Z'); // 09:00 Ташкент
let shared;
async function setup() {
  if (shared) { shared.sent.length = 0; delete shared.env.NET_DIGEST_CHAT; return shared; }
  const { env, sent } = makeEnv();
  await ensureSchema(env);
  for (const s of [...TECH_SCHEMA, ...TECH_MIGRATIONS]) await env.DB.prepare(s).run().catch(() => {});
  const ev = (no, code, ts) => env.DB.prepare(`INSERT INTO station_events(chat_id,msg_id,station_no,place,status,vendor_code,ts,created_at) VALUES(1,?,?,?,'Faulted',?,?,?)`).bind(Math.random() * 1e9 | 0, no, 'Ташкент', code, ts, ts).run();
  await ev(71, 'ModuleCommunicationFailure', '2026-12-17T01:00:00Z');
  await ev(71, 'ModuleCommunicationFailure', '2026-12-17T06:00:00Z');
  await ev(5, 'AcPowerLoss', '2026-12-17T22:00:00Z'); // 03:00 ночью
  await env.DB.prepare('INSERT INTO station_offline(station_no,day,n) VALUES(9,?,24),(12,?,8)').bind('2026-12-17', '2026-12-18').run();
  return (shared = { env, sent });
}

test('окна: вчера 00–24 и ночь до 09:00 по Ташкенту', () => {
  const w = windows(NOW);
  assert.equal(new Date(w.yFrom).toISOString(), '2026-12-16T19:00:00.000Z');
  assert.equal(new Date(w.nFrom).toISOString(), '2026-12-17T19:00:00.000Z');
  assert.equal(w.yday, '2026-12-17');
});

test('сводка: ночь и вчера разделены, хронический офлайн не считается новым', async () => {
  const { env } = await setup();
  const t = await networkDigest(env, NOW);
  assert.match(t, /Ночь[\s\S]*EnerGo 5[\s\S]*нет питания[\s\S]*Вчера/);
  assert.match(t, /Вчера[\s\S]*EnerGo 71[\s\S]*силовой модуль/);
  assert.match(t, /Ушли в офлайн ночью \(вчера работали\): EnerGo 12/);
  assert.match(t, /весь день — станций 1/);
});

test('отправка только в NET_DIGEST_CHAT; без переменной — никуда', async () => {
  const { env, sent } = await setup();
  assert.deepEqual(await sendNetworkDigest(env, { send: async (e, chat, text) => (sent.push({ chat, text }), { ok: true }) }, NOW), { skipped: 'no chat' });
  assert.equal(sent.length, 0);
  env.NET_DIGEST_CHAT = '-1002667712963';
  await sendNetworkDigest(env, { send: async (e, chat, text) => (sent.push({ chat, text }), { ok: true }) }, NOW);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat, '-1002667712963');
});
