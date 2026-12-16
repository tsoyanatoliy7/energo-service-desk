import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, msg } from './fake.mjs';
import { ensureSchema, resetSchemaFlag, createTicket, applyAction, getUser } from '../src/db.mjs';
import { handleUpdate } from '../src/bot.mjs';
import { mask, parseComplaint } from '../src/learn.mjs';

const ADMIN = { id: 1, name: 'Анатолий' };
const CC = { id: -100888, type: 'supergroup', title: 'EnerGo x Top Contact' };
let n = 20000;
const FORM = 'ФИ: Бегзод Контактный номер: +998 90 123 45 67 Тип обращения: Обращение Вид обращение: Станция не работает Номер локации: EnerGo 44 - Ойбек МФЙ Номер коннектора: 2 Суть обращения: Клиент сообщает что станция не работает, экран горит, авто 01 A 123 BC';

test('Маскировка персональных данных и разбор заявки колл-центра', () => {
  const m = mask(FORM);
  assert.doesNotMatch(m, /Бегзод|123 45 67|01 A 123 BC/);
  const c = parseComplaint(FORM);
  assert.equal(c.station_no, 44); assert.equal(c.kind, 'Станция не работает');
  assert.match(c.summary, /экран горит/); assert.doesNotMatch(c.summary, /Бегзод|\+998/);
});

async function setup() {
  resetSchemaFlag(); const { env, sent } = makeEnv(); env.BOT_USERNAME = 'EnerGosdbot'; env.ADMIN_TELEGRAM_ID = '1';
  await ensureSchema(env); await handleUpdate(env, msg(ADMIN, '/start'));
  return { env, sent };
}
const join = () => ({ update_id: ++n, my_chat_member: { chat: CC, from: { id: 1, first_name: 'Анатолий' }, old_chat_member: { status: 'left' }, new_chat_member: { status: 'administrator', user: { id: 777, is_bot: true } } } });
const cm = (text, from, extra = {}) => ({ update_id: ++n, message: { message_id: n, from, chat: CC, text, ...extra } });

test('Группа колл-центра: бот молча пишет жалобы и ответы команды; карточка станции по запросу', async () => {
  const { env, sent } = await setup();
  const before = sent.length;
  await handleUpdate(env, join());
  assert.equal((await env.DB.prepare('SELECT mode FROM tg_groups WHERE chat_id=?').bind(CC.id).first()).mode, 'cc');
  const f = cm(FORM, { id: 50, is_bot: true, first_name: 'Applications' });
  await handleUpdate(env, f);
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(60,'Алибек','manager','Продукт/IT',?)").bind(new Date().toISOString()).run();
  await handleUpdate(env, cm('Перезагрузил, пусть попробует', { id: 60, first_name: 'Alibek' }, { reply_to_message: { message_id: f.message.message_id } }));
  await handleUpdate(env, cm('просто болтовня', { id: 61, first_name: 'Оператор' }));
  assert.equal(sent.length, before, 'в группу ничего не пишем');
  const r = await env.DB.prepare('SELECT * FROM station_complaints').first();
  assert.equal(r.station_no, 44); assert.match(r.answer, /Перезагрузил/); assert.equal(r.answered_by, 'Alibek');
  assert.equal((await env.DB.prepare('SELECT COUNT(*) c FROM tickets').first()).c, 0);
  await handleUpdate(env, msg(ADMIN, 'EnerGo 44'));
  assert.match(sent.at(-1).text, /EnerGo 44[\s\S]*Станция не работает: 1[\s\S]*Перезагрузил/);
});

test('Учимся на ответах сотрудников EnerGo, ответы операторов Top Contact не считаем', async () => {
  const { env, sent } = await setup();
  await handleUpdate(env, join());
  const op = { id: 70, first_name: 'Anna (top contact)' }, op2 = { id: 71, first_name: 'Мадина' };
  const f = cm(FORM, op2);
  await handleUpdate(env, f);
  await handleUpdate(env, cm('Клиент перезвонил, ждёт', op, { reply_to_message: { message_id: f.message.message_id } }));
  await handleUpdate(env, cm('Уточните коннектор', op2, { reply_to_message: { message_id: f.message.message_id } }));
  let r = await env.DB.prepare('SELECT * FROM station_complaints').first();
  assert.equal(r.answer, null, 'ответы операторов не идут в «как отвечали»');
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(80,'Тимран','employee','Развитие',?)").bind(new Date().toISOString()).run();
  await handleUpdate(env, cm('Клиент перезвонил', { id: 90, first_name: 'ТК' }, { reply_to_message: { message_id: f.message.message_id } }));
  await handleUpdate(env, cm('EnerGo 44 перезагрузили удалённо, можно заряжать', { id: 80, first_name: 'Timran' }));
  r = await env.DB.prepare('SELECT * FROM station_complaints').first();
  assert.match(r.answer, /перезагрузили/); assert.equal(r.answered_by, 'Timran');
  const a = (await env.DB.prepare('SELECT who, staff, linked FROM complaint_answers ORDER BY id').all()).results;
  assert.deepEqual(a.map(x => [x.staff, x.linked]), [[0, 'reply'], [0, 'reply'], [0, 'reply'], [1, 'station']]);
  const { answerStats } = await import('../src/learn.mjs');
  const st = await answerStats(env, '2000-01-01');
  assert.deepEqual(st.by.map(x => [x.who, x.n]), [['Timran', 1]]);
  assert.equal(st.kinds[0].answered, 1);
});

test('Подключение по флагу: следующая группа входит в тихом режиме cc', async () => {
  const { env, sent } = await setup();
  await env.DB.prepare("INSERT INTO bot_settings(k,v,at) VALUES('next_join_mode','cc',?)").bind(new Date().toISOString()).run();
  const G = { id: -100999, type: 'supergroup', title: 'Группа без подсказки в названии' };
  const before = sent.length;
  await handleUpdate(env, { update_id: ++n, my_chat_member: { chat: G, from: { id: 1, first_name: 'Анатолий' }, old_chat_member: { status: 'left' }, new_chat_member: { status: 'member', user: { id: 777, is_bot: true } } } });
  assert.equal((await env.DB.prepare('SELECT mode FROM tg_groups WHERE chat_id=?').bind(G.id).first()).mode, 'cc');
  assert.equal(sent.length, before);
});

test('Самообучение: принятая задача по станции → «чем чинили» в карточке станции', async () => {
  const { env, sent } = await setup();
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(5,'Тимран','employee','Развитие',?)").bind(now).run();
  const id = await createTicket(env, { title: 'EnerGo 22: не идёт заряд', description: 'жалоба', priority: 'P2', due_at: now, author_id: 1, assignee_id: 5, station: 'EnerGo 22' });
  const tim = await getUser(env, 5), adm = await getUser(env, 1);
  await applyAction(env, tim, id, 'take');
  await applyAction(env, tim, id, 'review', 'заменил предохранитель силового модуля');
  const r = await applyAction(env, adm, id, 'accept');
  assert.ok(r.ok);
  const fx = await env.DB.prepare('SELECT * FROM station_fixes').first();
  assert.equal(fx.station_no, 22); assert.match(fx.fix, /предохранитель/);
  await handleUpdate(env, msg(ADMIN, 'станция 22'));
  assert.match(sent.at(-1).text, /Чем чинили[\s\S]*предохранитель/);
});

test('База знаний: в D1 после ensureSchema, поиск в боте по «/kb» и «?»', async () => {
  const { env, sent } = await setup();
  const n = (await env.DB.prepare('SELECT COUNT(*) c FROM kb_articles').first()).c;
  assert.ok(n >= 10);
  await handleUpdate(env, msg(ADMIN, '/kb возврат денег'));
  assert.match(sent.at(-1).text, /Возврат денег[\s\S]*заявлени/);
  await handleUpdate(env, msg(ADMIN, '? баланс не пополнился'));
  assert.match(sent.at(-1).text, /statement/);
});

test('Автоответ Top Contact: 100% совпадение — reply в группе; другой коннектор — молчим', async () => {
  const { env, sent } = await setup();
  await handleUpdate(env, join());
  const now = Date.now(), ago = h => new Date(now - h * 3600e3).toISOString();
  await env.DB.prepare("INSERT INTO station_events(chat_id,msg_id,station_no,place,connector,status,error_code,vendor_code,ts,created_at) VALUES(1,1,59,'Ташкент',1,'Faulted','OtherError','AcPowerLoss',?,?),(1,2,6,'Бекабад',1,'Faulted','OtherError','Overcurrent Fault',?,?),(1,3,71,'Ташкент',2,'Faulted','ConnectorLockFailure',NULL,?,?)").bind(ago(1), ago(1), ago(1), ago(1), ago(0.5), ago(0.5)).run();
  const F = (st, kind, conn) => `ФИ: Тест Тип обращения: Обращение Вид обращение: ${kind} Номер локации: EnerGo ${st} Номер коннектора: ${conn} Суть обращения: клиент жалуется`;
  const a = cm(F(59, 'Станция не работает', 1), { id: 50, is_bot: true, first_name: 'Applications' });
  await handleUpdate(env, a);
  const r = sent.find(s => s.chat_id === CC.id);
  assert.ok(r, 'ответили в группе'); assert.match(r.text, /EnerGo 59.*нет электропитания/); assert.equal(r.reply_parameters.message_id, a.message.message_id);
  const before = sent.filter(s => s.chat_id === CC.id).length;
  await handleUpdate(env, cm(F(6, 'Станция не работает', 3), { id: 50, is_bot: true, first_name: 'Applications' }));
  assert.equal(sent.filter(s => s.chat_id === CC.id).length, before, 'другой коннектор — молчим');
  await handleUpdate(env, cm(F(71, 'Не могу завершить заряд, коннектор не вытащить', 2), { id: 50, is_bot: true, first_name: 'Applications' }));
  assert.match(sent.filter(s => s.chat_id === CC.id).at(-1).text, /замка коннектора[\s\S]*youtube/);
  const m = (await env.DB.prepare('SELECT replied, reason FROM cc_matches ORDER BY id').all()).results;
  assert.deepEqual(m.map(x => x.replied), [1, 0, 1]); assert.equal(m[1].reason, 'другой коннектор');
});
