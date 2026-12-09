import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, msg } from './fake.mjs';
import { ensureSchema, resetSchemaFlag } from '../src/db.mjs';
import { handleUpdate } from '../src/bot.mjs';
import { syncDir, resetDirCache, isDeskAdmin } from '../src/teamdir.mjs';
import { siteLogin, sha } from '../src/tglogin.mjs';
import { authorized } from '../src/admin.mjs';

const kvMap = () => { const m = new Map(); return { _m: m, get: async (k, t) => { const v = m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, delete: async k => m.delete(k), put: async (k, v) => m.set(k, v) }; };
const DIR = { at: '2026-12-07T07:30:00Z', people: [
  { email: 'a@x', name: 'Анатолий', dept: 'Руководство', role: 'head', owner: true, tg: 1, desk_admin: true },
  { email: 's@x', name: 'Сардор', dept: 'Руководство', role: 'director', tg: 5, desk_admin: false },
  { email: 'al@x', name: 'Алибек', dept: 'Продукт и IT', role: 'manager', tg: 7, desk_admin: false },
  { email: 'g@x', name: 'Гость', dept: 'Внешние', role: 'guest', tg: null } ] };
async function setup(dir = DIR) {
  resetSchemaFlag(); resetDirCache();
  const { env, sent } = makeEnv(); env.SITE_DATA = kvMap(); env.ADMIN_TELEGRAM_ID = '1,9';
  if (dir) await env.SITE_DATA.put('team:dir', JSON.stringify(dir));
  await ensureSchema(env);
  return { env, sent };
}
const role = (env, id) => env.DB.prepare('SELECT role, department FROM users WHERE tg_id=?').bind(id).first();

test('Справочник сайта: /start сразу даёт роль и отдел, без подтверждения', async () => {
  const { env, sent } = await setup();
  await handleUpdate(env, msg({ id: 5, name: 'Sardor' }, '/start'));
  assert.deepEqual({ ...await role(env, 5) }, { role: 'director', department: 'Руководство' });
  await handleUpdate(env, msg({ id: 7, name: 'Alibek' }, '/start'));
  assert.deepEqual({ ...await role(env, 7) }, { role: 'manager', department: 'Продукт/IT' });
  assert.ok(!sent.some(s => /просит доступ/.test(s.text || '')));
});
test('Админ только с desk_admin; ADMIN_TELEGRAM_ID при снимке не действует; синк понижает лишних админов и закрывает их сессии', async () => {
  const { env } = await setup();
  assert.equal(await isDeskAdmin(env, 1), true);
  assert.equal(await isDeskAdmin(env, 9), false, 'был в ADMIN_TELEGRAM_ID, но в справочнике нет');
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(9,'Старый админ','admin','Руководство',?)").bind(now).run();
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(1,'Анатолий','employee','Общее',?)").bind(now).run();
  const p = 'ef'.repeat(32);
  await env.SITE_DATA.put('desk:pass:' + await sha(p), JSON.stringify({ tgId: 9, email: 'old@x', at: Date.now() }));
  assert.equal((await siteLogin(env, p)).status, 'not_admin');
  await syncDir(env);
  assert.equal((await role(env, 9)).role, 'employee');
  assert.deepEqual({ ...await role(env, 1) }, { role: 'admin', department: 'Руководство' });
  const p2 = '12'.repeat(32);
  await env.SITE_DATA.put('desk:pass:' + await sha(p2), JSON.stringify({ tgId: 1, email: 'a@x', at: Date.now() }));
  const r = await siteLogin(env, p2);
  assert.equal(r.status, 'ok');
  const req = new Request('https://x/desk/api/state', { headers: { cookie: r.cookie.split(';')[0] } });
  assert.ok(await authorized(req, env));
});
test('Нет снимка (или в нём нет ни одного desk_admin) — всё по-старому, никого не запираем', async () => {
  const { env } = await setup({ people: [{ tg: 1, desk_admin: false }] });
  assert.equal(await isDeskAdmin(env, 9), true);
  assert.deepEqual(await syncDir(env), { skipped: true });
});

test('Белый список: клиент (нет в справочнике) не получает служебного, в группе бот молчит', async () => {
  const { env, sent } = await setup();
  const G = { id: -100777, type: 'supergroup', title: 'Клиенты EnerGo' };
  await env.DB.prepare("INSERT INTO tg_groups(chat_id,title,department,active,created_at) VALUES(?,?,'Общее',1,?)").bind(G.id, G.title, new Date().toISOString()).run();
  const before = sent.length;
  await handleUpdate(env, { update_id: 99001, message: { message_id: 1, from: { id: 4242, first_name: 'Клиент' }, chat: G, text: '@EnerGosdbot станция не работает' } });
  await handleUpdate(env, { update_id: 99002, callback_query: { id: 'q', from: { id: 4242, first_name: 'Клиент' }, data: 't:1:take', message: { message_id: 2, chat: G } } });
  assert.equal(sent.filter(s => s.chat_id === G.id || s.method === 'sendMessage' && s.chat_id === G.id).length, 0);
  await handleUpdate(env, msg({ id: 4242, name: 'Client' }, '/start'));
  await handleUpdate(env, msg({ id: 4242, name: 'Client' }, 'EnerGo 44'));
  const toClient = sent.slice(before).filter(s => s.chat_id === 4242);
  assert.equal(toClient.length, 1, 'одна строка поддержки, не чаще раза в 12 ч');
  assert.match(toClient[0].text, /поддержк/); assert.doesNotMatch(toClient[0].text, /EnerGo 44/);
  assert.equal(await role(env, 4242), null, 'клиент не заводится в базе');
  assert.ok(!sent.some(s => /просит доступ/.test(s.text || '')));
});
