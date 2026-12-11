import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, msg } from './fake.mjs';
import { ensureSchema, resetSchemaFlag, createTicket } from '../src/db.mjs';
import { handleUpdate, send } from '../src/bot.mjs';
import { handleAdminApi } from '../src/admin.mjs';
import { siteLogin, sha } from '../src/tglogin.mjs';
import { resetHiddenCache } from '../src/hidden.mjs';

const kvMap = () => { const m = new Map(); return { _m: m, get: async (k, t) => { const v = m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, delete: async k => m.delete(k), put: async (k, v) => m.set(k, v) }; };
const CH = 50, AL = 60, RU = 2;
async function setup() {
  resetSchemaFlag(); resetHiddenCache();
  const { env, sent } = makeEnv(); env.SITE_DATA = kvMap(); env.ADMIN_TELEGRAM_ID = '1';
  await ensureSchema(env);
  const now = new Date().toISOString();
  for (const [id, n, role, d] of [[1, 'Анатолий', 'admin', 'Руководство'], [CH, 'Чингиз', 'admin', 'Руководство'], [AL, 'Alibek Kussainov', 'manager', 'Продукт/IT'], [RU, 'Рушана', 'employee', 'Операционный']])
    await env.DB.prepare('INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(?,?,?,?,?)').bind(id, n, role, d, now).run();
  const base = { priority: 'P2', due_at: new Date(Date.now() + 864e5).toISOString(), description: 'ok' };
  await createTicket(env, { ...base, title: 'Релиз приложения', author_id: 1, assignee_id: AL });
  await createTicket(env, { ...base, title: 'Обсудить с Алибеком API', author_id: 1, assignee_id: RU });
  await createTicket(env, { ...base, title: 'Пост к акции', author_id: 1, assignee_id: RU });
  return { env, sent };
}
async function cookieFor(env, email, tgId) {
  const p = 'cd'.repeat(32);
  await env.SITE_DATA.put('desk:pass:' + await sha(p), JSON.stringify({ tgId, email, name: 'x', at: Date.now() }));
  return (await siteLogin(env, p)).cookie.split(';')[0];
}
const api = (env, c, path, init = {}) => handleAdminApi(new Request('https://x' + path, { ...init, headers: { cookie: c, 'content-type': 'application/json' } }), env, path);

test('/desk глазами Чингиза: нет Алибека в людях, задачах и тексте; Анатолий видит всё', async () => {
  const { env } = await setup();
  const c = await cookieFor(env, 'cnurazkhanov@gmail.com', CH);
  const txt = await (await api(env, c, '/desk/api/state')).text();
  assert.doesNotMatch(txt, /алибек|alibek|kussainov/i);
  const st = JSON.parse(txt);
  assert.deepEqual(st.tasks.map(t => t.title), ['Пост к акции']);
  assert.equal((await api(env, c, '/desk/api/tasks/1')).status, 404);
  assert.equal((await api(env, c, '/desk/api/tasks/1/action', { method: 'POST', body: '{"action":"take"}' })).status, 404);
  const a = JSON.parse(await (await api(env, await cookieFor(env, 'boss@x', 1), '/desk/api/state')).text());
  assert.equal(a.tasks.length, 3);
});

test('Бот: Чингиз (Telegram привязан в EnerGoDoc) не получает упоминаний Алибека', async () => {
  const { env, sent } = await setup();
  await env.SITE_DATA.put('docs:tgof:cnurazkhanov@gmail.com', JSON.stringify({ id: CH }));
  await send(env, CH, 'Отчёт\nEG-0001 Alibek Kussainov просрочено\nEG-0003 Рушана ок');
  const m = sent.filter(s => s.method === 'sendMessage' && s.chat_id === CH).at(-1);
  assert.equal(m.text, 'Отчёт\nEG-0003 Рушана ок');
  const n = sent.length;
  await send(env, CH, 'По задаче', undefined, { ticket_id: 1, kind: 'x' });
  assert.equal(sent.length, n, 'про задачу Алибека не пишем');
  await send(env, 1, 'EG-0001 Alibek Kussainov');
  assert.match(sent.at(-1).text, /Alibek/, 'остальным как раньше');
  await handleUpdate(env, msg({ id: CH, name: 'Чингиз' }, 'мои задачи'));
  assert.ok(sent.filter(s => s.chat_id === CH).every(s => !/alibek|алибек/i.test(JSON.stringify(s))));
});

test('скрытые из справочника сайта (team:dir hide) действуют и в Service Desk', async () => {
  const { hiddenForViewer, resetHiddenCache } = await import('../src/hidden.mjs');
  const { resetDirCache } = await import('../src/teamdir.mjs');
  resetHiddenCache(); resetDirCache();
  const dir = { at: 'x', people: [{ email: 'boss@x', tg: 1, desk_admin: true }, { email: 'a@x', tg: 77, hide: ['Рушана'] }] };
  const env = { SITE_DATA: { get: async (k, t) => k === 'team:dir' ? dir : null } };
  assert.deepEqual(await hiddenForViewer(env, { tgId: 77 }), ['Рушана']);
  assert.deepEqual(await hiddenForViewer(env, { email: 'A@x' }), ['Рушана']);
  resetHiddenCache(); resetDirCache();
});
