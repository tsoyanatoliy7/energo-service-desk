import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, msg } from './fake.mjs';
import { ensureSchema, resetSchemaFlag, createTicket, iso } from '../src/db.mjs';
import { handleUpdate, send } from '../src/bot.mjs';
import { handleAdminApi } from '../src/admin.mjs';
import { startLogin, pollLogin } from '../src/tglogin.mjs';
import { hideRe, mentions, resetHiddenCache } from '../src/hidden.mjs';

const ADMIN = { id: 1, name: 'Анатолий' }, CH = { id: 77, name: 'Чингиз' };
const re = hideRe(['Алибек']);
test('Чингиз в /desk и в личке бота не видит Алибека', async () => {
  resetSchemaFlag(); resetHiddenCache();
  const { env, sent } = makeEnv(); env.BOT_USERNAME = 'EnerGosdbot';
  env.SITE_DATA = { get: async (k) => k === 'docs:tgof:cnurazkhanov@gmail.com' ? { id: 77 } : null };
  await ensureSchema(env);
  await handleUpdate(env, msg(ADMIN, '/start'));
  for (const [id, name, role] of [[77, 'Чингиз', 'admin'], [55, 'Alibek Kussainov', 'manager'], [66, 'Асадбек', 'employee']])
    await env.DB.prepare('INSERT INTO users(tg_id,full_name,username,role,department,created_at) VALUES(?,?,?,?,?,?)').bind(id, name, null, role, 'Продукт/IT', iso()).run();
  const due = iso(Date.now() + 864e5);
  const a = await createTicket(env, { title: 'Сайт', description: 'x', priority: 'P2', due_at: due, author_id: 1, assignee_id: 55 });
  const b = await createTicket(env, { title: 'Спросить у Алибека ключ', description: 'x', priority: 'P2', due_at: due, author_id: 1, assignee_id: 66 });
  const c = await createTicket(env, { title: 'Станция E05', description: 'x', priority: 'P2', due_at: due, author_id: 1, assignee_id: 66 });
  const s = await startLogin(env);
  await handleUpdate(env, msg(CH, `/start login_${s.nonce}`));
  const cookie = (await pollLogin(env, s.nonce, s.poll)).cookie.split(';')[0];
  const get = p => handleAdminApi(new Request('https://x' + p, { headers: { cookie } }), env, p);
  const st = await (await get('/desk/api/state')).text();
  assert.ok(!mentions(st, re), st); assert.match(st, /Станция E05/); assert.match(st, /Асадбек/);
  assert.equal((await get('/desk/api/tasks/' + a)).status, 404);
  assert.equal((await get('/desk/api/tasks/' + b)).status, 404);
  assert.equal((await get('/desk/api/tasks/' + c)).status, 200);
  await send(env, 77, 'Отчёт: у Alibek Kussainov 2 задачи', { inline_keyboard: [[{ text: 'Алибек', callback_data: 'a:1:55' }]] });
  assert.ok(!mentions(sent.at(-1), re));
  await send(env, 1, 'Отчёт: у Alibek Kussainov 2 задачи');
  assert.match(sent.at(-1).text, /Alibek/);
});
