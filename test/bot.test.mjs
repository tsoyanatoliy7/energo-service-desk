import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, msg, cb } from './fake.mjs';
import { ensureSchema, resetSchemaFlag } from '../src/db.mjs';
import { handleUpdate } from '../src/bot.mjs';
import { hourly } from '../src/cron.mjs';
import { handleAdminApi } from '../src/admin.mjs';

const ADMIN = { id: 1, name: 'Виктор' }, DIMASH = { id: 2, name: 'Димаш' }, KAMILA = { id: 3, name: 'Камила' };
async function setup() {
  resetSchemaFlag();
  const { env, sent } = makeEnv();
  await ensureSchema(env);
  const now = new Date().toISOString();
  for (const [id, n, role] of [[1, 'Виктор', 'admin'], [2, 'Димаш', 'employee'], [3, 'Камила', 'employee']])
    await env.DB.prepare('INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(?,?,?,?,?)').bind(id, n, role, 'Сервис', now).run();
  return { env, sent };
}
const lastTo = (sent, id) => [...sent].reverse().find(s => s.method === 'sendMessage' && s.chat_id === id);
const draftToken = s => s.reply_markup.inline_keyboard.flat().find(b => b.callback_data.startsWith('c:')).callback_data.slice(2);
const count = async (env, sql = 'SELECT COUNT(*) AS n FROM tickets') => (await env.DB.prepare(sql).first()).n;

test('станции загружены', async () => {
  const { env } = await setup();
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM stations'), 109);
});

test('«Поставь Димашу…» назначает Димаша, а не автора', async () => {
  const { env, sent } = await setup();
  await handleUpdate(env, msg(ADMIN, 'Поставь Димашу проверить зарядку на EnerGo 17 до завтра 18:00, срочно'));
  const m = lastTo(sent, 1);
  assert.match(m.text, /Димаш/);
  assert.match(m.text, /EnerGo 17/);
  assert.match(m.text, /P1/);
  const s = JSON.parse((await env.DB.prepare('SELECT payload FROM sessions WHERE tg_id=1').first()).payload);
  assert.equal(s.assignee_id, 2);
  assert.doesNotMatch(s.title, /Димаш|завтра|срочно/i);
});

test('«Исполнитель Камила» правит тот же черновик, а неизвестное имя не сбрасывает его', async () => {
  const { env, sent } = await setup();
  await handleUpdate(env, msg(ADMIN, 'Поставь Димашу заменить кабель на EnerGo 5'));
  const before = JSON.parse((await env.DB.prepare('SELECT payload FROM sessions WHERE tg_id=1').first()).payload);
  await handleUpdate(env, msg(ADMIN, 'Исполнитель Камила'));
  let s = JSON.parse((await env.DB.prepare('SELECT payload FROM sessions WHERE tg_id=1').first()).payload);
  assert.equal(s.assignee_id, 3);
  assert.equal(s.title, before.title);
  await handleUpdate(env, msg(ADMIN, 'Исполнитель Петя'));
  assert.match(lastTo(sent, 1).text, /не менял/);
  s = JSON.parse((await env.DB.prepare('SELECT payload FROM sessions WHERE tg_id=1').first()).payload);
  assert.equal(s.assignee_id, 3);
});

test('двойное нажатие и старая кнопка не создают дубль', async () => {
  const { env, sent } = await setup();
  await handleUpdate(env, msg(ADMIN, 'Поставь Димашу проверить счётчик на EnerGo 3 завтра'));
  const old = draftToken(lastTo(sent, 1));
  await handleUpdate(env, msg(ADMIN, 'Приоритет P3'));
  const fresh = draftToken(lastTo(sent, 1));
  assert.notEqual(old, fresh);
  await handleUpdate(env, cb(ADMIN, 'c:' + old));
  assert.equal(await count(env), 0, 'старая кнопка не должна создавать задачу');
  await handleUpdate(env, cb(ADMIN, 'c:' + fresh));
  await handleUpdate(env, cb(ADMIN, 'c:' + fresh));
  assert.equal(await count(env), 1);
  const t = await env.DB.prepare('SELECT * FROM tickets').first();
  assert.equal(t.priority, 'P3');
  assert.equal(t.assignee_id, 2);
  assert.ok(lastTo(sent, 2), 'исполнитель получил уведомление');
});

test('повтор update_id от Telegram игнорируется', async () => {
  const { env, sent } = await setup();
  const u = msg(ADMIN, 'мои задачи');
  await handleUpdate(env, u); await handleUpdate(env, u);
  assert.equal(sent.filter(s => s.chat_id === 1).length, 1);
});

test('жизненный цикл: взять → блокер → на проверку → принять', async () => {
  const { env, sent } = await setup();
  await handleUpdate(env, msg(ADMIN, 'Поставь Димашу заменить разъём на EnerGo 9 до завтра'));
  await handleUpdate(env, cb(ADMIN, 'c:' + draftToken(lastTo(sent, 1))));
  await handleUpdate(env, cb(DIMASH, 't:1:take'));
  await handleUpdate(env, msg(DIMASH, 'По EG-0001 ждём запчасть'));
  let t = await env.DB.prepare('SELECT * FROM tickets WHERE id=1').first();
  assert.equal(t.status, 'blocked');
  await handleUpdate(env, msg(DIMASH, 'По EG-1 заменили, тестовая зарядка прошла'));
  t = await env.DB.prepare('SELECT * FROM tickets WHERE id=1').first();
  assert.equal(t.status, 'review');
  await handleUpdate(env, cb(KAMILA, 't:1:accept'));
  assert.equal((await env.DB.prepare('SELECT status FROM tickets WHERE id=1').first()).status, 'review', 'чужой сотрудник не принимает');
  await handleUpdate(env, cb(ADMIN, 't:1:accept'));
  assert.equal((await env.DB.prepare('SELECT status FROM tickets WHERE id=1').first()).status, 'closed');
});

test('просрочки, напоминания и вопрос «А ты напоминал?» в контексте', async () => {
  const { env, sent } = await setup();
  const NOW = Date.UTC(2026, 11, 7, 6, 0); // 11:00 Ташкент
  const past = new Date(NOW - 5 * 3600e3).toISOString(), now = new Date(NOW).toISOString();
  for (const [title, who] of [['Проверить EnerGo 1', 2], ['Проверить EnerGo 2', 3]])
    await env.DB.prepare(`INSERT INTO tickets(title,description,priority,due_at,author_id,assignee_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,'in_progress',?,?)`).bind(title, 'ok', 'P2', past, 1, who, now, now).run();
  const r = await hourly(env, NOW);
  assert.equal(r.late, 2);
  await hourly(env, NOW); // второй раз в тот же час не шлёт повторно
  assert.equal(await count(env, "SELECT COUNT(*) AS n FROM notifications WHERE kind='overdue'"), 2);
  await handleUpdate(env, msg(ADMIN, 'Что просрочено?'));
  assert.match(lastTo(sent, 1).text, /Просрочено: 2/);
  await handleUpdate(env, msg(ADMIN, 'А ты напоминал?'));
  const a = lastTo(sent, 1).text;
  assert.match(a, /этим 2 задачам/);
  assert.match(a, /EG-0001: 1 отправлено/);
});

test('новый человек ждёт подтверждения, админ подтверждает кнопкой', async () => {
  const { env, sent } = await setup();
  const NEW = { id: 9, name: 'Санжар' };
  await handleUpdate(env, msg(NEW, '/start'));
  assert.equal((await env.DB.prepare('SELECT role FROM users WHERE tg_id=9').first()).role, 'pending');
  assert.ok(lastTo(sent, 1).reply_markup);
  await handleUpdate(env, msg(NEW, 'Поставь Димашу что-нибудь'));
  assert.equal(await count(env, 'SELECT COUNT(*) AS n FROM sessions'), 0);
  await handleUpdate(env, cb(ADMIN, 'ap:9'));
  assert.equal((await env.DB.prepare('SELECT role FROM users WHERE tg_id=9').first()).role, 'employee');
  assert.match(lastTo(sent, 9).text, /Доступ открыт/);
});

test('админка: без ключа 401, с ключом создаёт задачу и уведомляет', async () => {
  const { env, sent } = await setup();
  env.DESK_KEY = 'k'.repeat(32);
  const req = (path, method = 'GET', body, key) => new Request('https://x' + path, { method, headers: key ? { 'x-desk-key': key } : {}, body: body ? JSON.stringify(body) : undefined });
  assert.equal((await handleAdminApi(req('/desk/api/state'), env, '/desk/api/state')).status, 401);
  assert.equal((await handleAdminApi(req('/desk/api/state', 'GET', null, 'wrong'), env, '/desk/api/state')).status, 401);
  const r = await handleAdminApi(req('/desk/api/tasks', 'POST', { title: 'Проверить EnerGo 7', description: 'Фото экрана', assignee_id: 3, station: 'EnerGo 7', priority: 'P1', due_at: new Date(Date.now() + 864e5).toISOString() }, env.DESK_KEY), env, '/desk/api/tasks');
  assert.equal(r.status, 200);
  assert.equal((await r.json()).no, 'EG-0001');
  assert.match(lastTo(sent, 3).text, /из админки/);
  const st = await (await handleAdminApi(req('/desk/api/state', 'GET', null, env.DESK_KEY), env, '/desk/api/state')).json();
  assert.equal(st.tasks.length, 1);
  assert.equal(st.stations.length, 109);
  assert.equal(st.stations[0].id.startsWith('EnerGo 1'), true);
});
