import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, msg } from './fake.mjs';
import { ensureSchema, resetSchemaFlag } from '../src/db.mjs';
import { handleUpdate } from '../src/bot.mjs';
import { isPayment } from '../src/payments.mjs';

const kvMap = () => { const m = new Map(); return { _m: m, get: async (k, t) => { const v = m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, delete: async k => m.delete(k), put: async (k, v) => m.set(k, v) }; };
const BOSS = { id: 1, name: 'Анатолий' };
async function setup() { resetSchemaFlag(); const { env, sent } = makeEnv(); env.BOT_USERNAME = 'EnerGosdbot'; env.PAY_BOT_USERNAME = 'energo_oplaty_bot'; env.SITE_DATA = kvMap(); await ensureSchema(env); await handleUpdate(env, msg(BOSS, '/start')); return { env, sent }; }
const last = sent => sent.filter(s => s.method === 'sendMessage' && s.chat_id === 1).at(-1).text;
const tickets = env => env.DB.prepare('SELECT COUNT(*) AS n FROM tickets').first().then(r => r.n);

test('Что считается про оплату', () => {
  for (const t of ['оплатить счёт 1234', 'Напомни Милане про счет', 'счёт-фактура от Уздавэнерго', 'to\'lov qilish kerak', 'платёж по аренде']) assert.ok(isPayment(t), t);
  for (const t of ['проверь счётчик на EnerGo 5', 'сделай расчёт окупаемости', 'подготовь пост к акции']) assert.ok(!isPayment(t), t);
});
test('Про счёт задачу не заводит; бот оплат уже писал → отметка для сайта, людям Service Desk не пишет', async () => {
  const { env, sent } = await setup();
  await env.SITE_DATA.put('docs:view', JSON.stringify({ cards: [{ id: 8196, sf: '1234', title: 'Аренда EnerGo 12', st: 'new', d: 1765000000 }] }));
  await env.SITE_DATA.put('docs:ntf:8196:new', '{"at":1}');
  const before = sent.length;
  await handleUpdate(env, msg(BOSS, 'Напомни про оплату счёта 1234'));
  assert.equal(await tickets(env), 0);
  assert.match(last(sent), /на согласовании у Виктор или Сардор[\s\S]*Попросил бота оплат/);
  assert.ok(env.SITE_DATA._m.has('docs:nudge:8196'));
  assert.deepEqual(JSON.parse(env.SITE_DATA._m.get('docs:nudgeq')), [{ id: 8196, by: 'Анатолий' }]);
  assert.ok(sent.slice(before).every(s => s.chat_id === 1), 'никому кроме спросившего');
  await handleUpdate(env, msg(BOSS, 'счёт 1234 ещё раз напомни'));
  assert.match(last(sent), /не раньше чем через 4 часа/);
});
test('Бот оплат ещё не писал / счёт не найден', async () => {
  const { env, sent } = await setup();
  await env.SITE_DATA.put('docs:view', JSON.stringify({ cards: [{ id: 5, sf: '777', title: 'ЭЭ', st: 'ok', d: 1765000000 }] }));
  await handleUpdate(env, msg(BOSS, 'оплатить счёт 777'));
  assert.match(last(sent), /ещё не писал/);
  assert.ok(!env.SITE_DATA._m.has('docs:nudge:5'));
  await handleUpdate(env, msg(BOSS, 'надо оплатить аренду'));
  assert.match(last(sent), /загрузите в группу оплат/);
  assert.equal(await tickets(env), 0);
});
test('В группу оплат Service Desk не подключается', async () => {
  const { env, sent } = await setup();
  await handleUpdate(env, { update_id: 99001, my_chat_member: { chat: { id: -100777, type: 'supergroup', title: 'EnerGo Оплаты' }, from: { id: 1, first_name: 'Анатолий' }, new_chat_member: { status: 'member' } } });
  assert.ok(sent.some(s => s.method === 'leaveChat'));
});
