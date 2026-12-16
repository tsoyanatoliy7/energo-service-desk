import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, msg } from './fake.mjs';
import { ensureSchema, resetSchemaFlag } from '../src/db.mjs';
import { handleUpdate } from '../src/bot.mjs';
import { parseStatus, techSummary } from '../src/tech.mjs';

const ADMIN = { id: 1, name: 'Анатолий' };
const TECH = { id: -100777, type: 'supergroup', title: 'Energo-Tech', is_forum: true };
const EBOT = { id: 555, is_bot: true, first_name: 'EnergoBot' };
let n = 9000;
const added = () => ({ update_id: ++n, my_chat_member: { chat: TECH, from: { id: ADMIN.id, first_name: ADMIN.name }, old_chat_member: { status: 'left' }, new_chat_member: { status: 'administrator', user: { id: 777, is_bot: true } } } });
const st = (text, from = EBOT) => ({ update_id: ++n, message: { message_id: n, message_thread_id: 3, from, chat: TECH, text } });
const S1 = 'Станция EVSE_2_energo0087 Янгирабат, EnerGo 84 прислала статус Faulted\n\n{"connectorId":2,"errorCode":"OtherError","status":"Faulted","timestamp":"2026-12-09T02:05:57.000Z","vendorErrorCode":"CCUcommunicationfailure","t":"core.Models.Ocpp.v16.Requests.StatusNotificationRequest"}';
const S2 = 'Станция EVSE_1_energo0087 Янгирабат, EnerGo 84 прислала статус Faulted\n\n{"connectorId":1,"errorCode":"OtherError","status":"Faulted","timestamp":"2026-12-09T02:06:01.000Z","vendorErrorCode":"AcPowerLoss"}';

test('Разбор статуса EnergoBot', () => {
  const p = parseStatus(S1);
  assert.equal(p.station_no, 84); assert.equal(p.place, 'Янгирабат'); assert.equal(p.connector, 2);
  assert.equal(p.status, 'Faulted'); assert.equal(p.vendor_code, 'CCUcommunicationfailure'); assert.equal(p.evse, 'EVSE_2_energo0087');
  const q = parseStatus('Станция EVSE_2_energo0074 Ферганская область, EnerGo 104 прислала статус Faulted');
  assert.equal(q.station_no, 104); assert.equal(q.place, 'Ферганская область');
  assert.equal(parseStatus('просто текст'), null);
});

test('Energo-Tech: бот молча пишет статусы, в группу ничего не шлёт, задачи не ставит', async () => {
  resetSchemaFlag(); const { env, sent } = makeEnv(); env.BOT_USERNAME = 'EnerGosdbot'; env.ADMIN_TELEGRAM_ID = '1';
  await ensureSchema(env); await handleUpdate(env, msg(ADMIN, '/start'));
  const before = sent.length;
  await handleUpdate(env, added());
  const g = await env.DB.prepare('SELECT * FROM tg_groups WHERE chat_id=?').bind(TECH.id).first();
  assert.equal(g.mode, 'tech'); assert.equal(g.auto, 0);
  await handleUpdate(env, st(S1)); await handleUpdate(env, st(S2));
  await handleUpdate(env, st('Алибек, посмотри станцию 84 срочно', { id: ADMIN.id, first_name: ADMIN.name }));
  assert.equal(sent.length, before, 'в группу и в личку ничего не отправлено');
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS c FROM station_events').first()).c, 2);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS c FROM tickets').first()).c, 0);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS c FROM group_msgs').first()).c, 0);
  const s = await techSummary(env, 7);
  assert.equal(s.byStation[0].station_no, 84); assert.equal(s.byStation[0].faulted, 2);
});

test('Energo-Tech: бота добавил админ, потом владелец группы (не админ SD) сделал его администратором — бот остаётся и молчит', async () => {
  resetSchemaFlag(); const { env, sent } = makeEnv(); env.BOT_USERNAME = 'EnerGosdbot'; env.ADMIN_TELEGRAM_ID = '1';
  await ensureSchema(env); await handleUpdate(env, msg(ADMIN, '/start'));
  const before = sent.length;
  await handleUpdate(env, { update_id: ++n, my_chat_member: { chat: TECH, from: { id: ADMIN.id, first_name: ADMIN.name }, old_chat_member: { status: 'left' }, new_chat_member: { status: 'member', user: { id: 777, is_bot: true } } } });
  await handleUpdate(env, { update_id: ++n, my_chat_member: { chat: TECH, from: { id: 42, first_name: 'Евгений' }, old_chat_member: { status: 'member' }, new_chat_member: { status: 'administrator', user: { id: 777, is_bot: true } } } });
  assert.equal(sent.length, before);
  assert.equal((await env.DB.prepare('SELECT active, mode FROM tg_groups WHERE chat_id=?').bind(TECH.id).first()).active, 1);
});

import { applyRules, statusDigest, morningDigest } from '../src/tech.mjs';
const H = 3600e3;
async function rulesEnv() {
  resetSchemaFlag(); const { env, sent } = makeEnv(); env.BOT_USERNAME = 'EnerGosdbot'; env.ADMIN_TELEGRAM_ID = '1';
  await ensureSchema(env); await handleUpdate(env, msg(ADMIN, '/start'));
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,username,role,department,created_at) VALUES(913551,'Alibek Kussainov','alibekl','manager','Продукт/IT',?),(785373094,'Озод',NULL,'manager','Развитие',?)").bind(now, now).run();
  await handleUpdate(env, added());
  return { env, sent };
}
const J = (st, place, c, e, v, ts) => `Станция EVSE_${c}_energo00${st} ${place}, EnerGo ${st} прислала статус Faulted\n\n${JSON.stringify({ connectorId: c, errorCode: e, status: 'Faulted', timestamp: ts, vendorErrorCode: v })}`;

test('Правило 2: серьёзный код → задача Алибеку с переходом к Озоду, вторая ошибка не плодит задачу', async () => {
  const { env, sent } = await rulesEnv();
  const t0 = new Date().toISOString();
  await handleUpdate(env, st(J(44, 'Ташкент', 1, 'OtherError', 'ModuleCommunicationFailure', t0)));
  await handleUpdate(env, st(J(44, 'Ташкент', 2, 'OtherError', 'chargeerror', t0)));
  const tk = (await env.DB.prepare('SELECT * FROM tickets').all()).results;
  assert.equal(tk.length, 1);
  assert.equal(tk[0].assignee_id, 913551); assert.equal(tk[0].next_assignee, 785373094); assert.equal(tk[0].station, 'EnerGo 44');
  assert.match(tk[0].description, /Energo-Tech за 24 ч/);
  assert.ok(sent.some(s => s.chat_id === 913551 && /Energo-Tech: задача по станции/.test(s.text)));
  assert.ok(!sent.some(s => s.chat_id === TECH.id && s.method === 'sendMessage'), 'в группу не пишем');
});
test('Правило 3: аварийная кнопка → Озоду; правило 4: свет и связь — только через 3 часа', async () => {
  const { env } = await rulesEnv();
  const now = Date.now(), ago = h => new Date(now - h * H).toISOString();
  await handleUpdate(env, st(J(6, 'Бекабад', 1, 'OtherError', 'EmergencyStopFault', ago(0))));
  let tk = (await env.DB.prepare('SELECT * FROM tickets').all()).results;
  assert.equal(tk.length, 1); assert.equal(tk[0].assignee_id, 785373094);
  await handleUpdate(env, st(J(9, 'Самарканд', 1, 'OtherError', 'AcPowerLoss', ago(1))));
  await handleUpdate(env, st(J(9, 'Самарканд', 1, 'OtherError', 'AcPowerLoss', ago(0.5))));
  assert.equal((await env.DB.prepare('SELECT COUNT(*) c FROM tickets').first()).c, 1, 'час без света — не задача');
  await handleUpdate(env, st(J(22, 'Ургут', 2, 'OtherError', 'CCUcommunicationfailure', ago(4))));
  await handleUpdate(env, st(J(22, 'Ургут', 2, 'OtherError', 'CCUcommunicationfailure', ago(0))));
  tk = (await env.DB.prepare("SELECT * FROM tickets WHERE station='EnerGo 22'").all()).results;
  assert.equal(tk.length, 1); assert.equal(tk[0].assignee_id, 913551);
});
test('Массовое отключение света в районе — не задача', async () => {
  const { env } = await rulesEnv();
  const now = Date.now(), ago = h => new Date(now - h * H).toISOString();
  for (const s of [60, 61]) await handleUpdate(env, st(J(s, 'Самаркандская область', 1, 'OtherError', 'AcPowerLoss', ago(0.2))));
  await handleUpdate(env, st(J(62, 'Самаркандская область', 1, 'OtherError', 'AcPowerLoss', ago(4))));
  await handleUpdate(env, st(J(62, 'Самаркандская область', 1, 'OtherError', 'AcPowerLoss', ago(0))));
  assert.equal((await env.DB.prepare('SELECT COUNT(*) c FROM tickets').first()).c, 0);
});
test('Правило 1: обычная задача по станции получает статусы; правило 5: сводка 09:00', async () => {
  const { env, sent } = await rulesEnv();
  const now = Date.now(), ago = h => new Date(now - h * H).toISOString();
  await handleUpdate(env, st(J(2, 'Ташкент', 1, 'ConnectorLockFailure', null, ago(5))));
  await handleUpdate(env, st(J(2, 'Ташкент', 1, 'ConnectorLockFailure', null, ago(1))));
  const { createTicket } = await import('../src/db.mjs');
  const id = await createTicket(env, { title: 'Клиент: станция не заряжает', description: 'жалоба', priority: 'P2', due_at: ago(-5), author_id: 1, assignee_id: 913551, station: 'EnerGo 2' });
  const t = await env.DB.prepare('SELECT description FROM tickets WHERE id=?').bind(id).first();
  assert.match(t.description, /ConnectorLockFailure ×2/);
  const r = await morningDigest(env, { send: async (e, chat, text) => sent.push({ chat_id: chat, text }) });
  assert.equal(r.long, 1);
  assert.ok(sent.some(s => s.chat_id === 785373094 && /EnerGo 2.*4 ч/.test(s.text)));
});
test('Повтор ошибки по станции с открытой автозадачей — запись в историю, без новой задачи', async () => {
  const { env } = await rulesEnv();
  const t0 = new Date().toISOString();
  await handleUpdate(env, st(J(44, 'Ташкент', 1, 'OtherError', 'ModuleCommunicationFailure', t0)));
  await handleUpdate(env, st(J(44, 'Ташкент', 1, 'OtherError', 'ModuleCommunicationFailure', t0)));
  assert.equal((await env.DB.prepare('SELECT COUNT(*) c FROM tickets').first()).c, 1);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) c FROM events WHERE event_type='station_status'").first()).c, 1);
});
test('Режим «только важное»: CCU и замок задач не ставят, аварийная кнопка ставит; вечерняя сводка', async () => {
  const { env, sent } = await rulesEnv();
  env.TECH_RULES = 'important';
  const now = Date.now(), ago = h => new Date(now - h * H).toISOString();
  await handleUpdate(env, st(J(22, 'Ургут', 2, 'OtherError', 'CCUcommunicationfailure', ago(4))));
  await handleUpdate(env, st(J(22, 'Ургут', 2, 'OtherError', 'CCUcommunicationfailure', ago(0))));
  for (let i = 0; i < 3; i++) await handleUpdate(env, st(J(71, 'Ташкент', 1, 'ConnectorLockFailure', '', ago(i))));
  assert.equal((await env.DB.prepare('SELECT COUNT(*) c FROM tickets').first()).c, 0);
  await handleUpdate(env, st(J(83, 'Алмалык', 1, 'OtherError', 'Emergency stop press,or emergency stop is broken', ago(0))));
  assert.equal((await env.DB.prepare('SELECT COUNT(*) c FROM tickets').first()).c, 1);
  await morningDigest(env, { send: async (e, to, text) => sent.push({ chat_id: to, text }) }, false, now, true);
  assert.ok(sent.some(s => s.chat_id === 913551 && /за день \(с 09:00\)[\s\S]*EnerGo 22/.test(s.text)));
});
