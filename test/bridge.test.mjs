// Канал «бот оплат → Service Desk» (Анатолий 11.12.2026): только известным людям, с пометкой, без повторов.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './fake.mjs';
import { ensureSchema } from '../src/db.mjs';
import { bridgeUser, bridgeNotify } from '../src/bridge.mjs';

test('мост: пишет только тем, кто есть в базе, и не повторяет тот же ref', async () => {
  const { env } = makeEnv(); await ensureSchema(env);
  const kv = new Map(); env.SITE_DATA = { get: async k => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } };
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,username,role,department,created_at) VALUES(77,'Тимран','t','employee','Развитие','x')").run();
  assert.equal((await bridgeUser(env, 77)).name, 'Тимран');
  assert.equal((await bridgeUser(env, 5)).known, false);
  const out = []; const send = async (e, chat, text) => { out.push([chat, text]); return { ok: true }; };
  assert.equal((await bridgeNotify(env, { tgId: 5, text: 'x' }, send)).reason, 'unknown_user');
  assert.deepEqual(await bridgeNotify(env, { tgId: 77, text: 'СФ <b>', ref: 'mgr:2026-12-11' }, send), { ok: true });
  assert.equal((await bridgeNotify(env, { tgId: 77, text: 'СФ', ref: 'mgr:2026-12-11' }, send)).dup, true);
  assert.equal(out.length, 1); assert.match(out[0][1], /От бота оплат/); assert.match(out[0][1], /СФ &lt;b&gt;/);
});
