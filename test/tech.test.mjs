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
