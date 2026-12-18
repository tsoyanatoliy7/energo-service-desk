import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, msg } from './fake.mjs';
import { ensureSchema, resetSchemaFlag } from '../src/db.mjs';
import { handleUpdate } from '../src/bot.mjs';

const ADMIN = { id: 1, name: 'Анатолий' }, VIKTOR = { id: 2, name: 'Виктор' }, STRANGER = { id: 9, name: 'Чужой' };
const GROUP = { id: -100500, type: 'supergroup', title: 'Боги маркетинга' };
let n = 5000;
const added = from => ({ update_id: ++n, my_chat_member: { chat: GROUP, from: { id: from.id, first_name: from.name }, old_chat_member: { status: 'left' }, new_chat_member: { status: 'member', user: { id: 777, is_bot: true } } } });
const gmsg = (from, text, extra = {}) => ({ update_id: ++n, message: { message_id: n, from: { id: from.id, first_name: from.name }, chat: GROUP, text, ...extra } });
async function setup() { resetSchemaFlag(); const { env, sent } = makeEnv(); env.BOT_USERNAME = 'EnerGosdbot'; env.ADMIN_TELEGRAM_ID = '1,2'; await ensureSchema(env); await handleUpdate(env, msg(ADMIN, '/start')); await env.DB.prepare("INSERT INTO bot_settings(k,v,at) VALUES('next_join_mode','work',?)").bind(new Date().toISOString()).run(); return { env, sent }; }

test('Группу подключает админ из списка, даже если ещё не писал боту; отдел угадан по названию', async () => {
  const { env, sent } = await setup();
  await handleUpdate(env, added(VIKTOR));
  const g = await env.DB.prepare('SELECT * FROM tg_groups WHERE chat_id=?').bind(GROUP.id).first();
  assert.equal(g.department, 'Операционный');
  assert.match(sent.at(-1).text, /Service Desk подключён/);
});
test('Чужой добавил бота — бот выходит', async () => {
  const { env, sent } = await setup();
  await handleUpdate(env, added(STRANGER));
  assert.ok(sent.some(s => s.method === 'leaveChat'));
  assert.equal(await env.DB.prepare('SELECT * FROM tg_groups').first(), null);
});
test('Обычную переписку бот игнорирует, на упоминание реагирует; /dept меняет отдел', async () => {
  const { env, sent } = await setup();
  await handleUpdate(env, added(ADMIN));
  const before = sent.length;
  await handleUpdate(env, gmsg(ADMIN, 'просто болтаем'));
  assert.equal(sent.length, before);
  await handleUpdate(env, gmsg(ADMIN, '@EnerGosdbot мои задачи'));
  assert.ok(sent.slice(before).some(s => s.method === 'setMessageReaction'));
  await handleUpdate(env, gmsg(STRANGER, '/dept Финансы'));
  assert.equal((await env.DB.prepare('SELECT department FROM tg_groups').first()).department, 'Операционный');
  await handleUpdate(env, gmsg(ADMIN, '/dept Развитие'));
  assert.equal((await env.DB.prepare('SELECT department FROM tg_groups').first()).department, 'Развитие');
});
test('Бота удалили из группы — группа неактивна', async () => {
  const { env } = await setup();
  await handleUpdate(env, added(ADMIN));
  const u = added(ADMIN); u.my_chat_member.new_chat_member.status = 'left';
  await handleUpdate(env, u);
  assert.equal((await env.DB.prepare('SELECT active FROM tg_groups').first()).active, 0);
});

test('Без флага work любая новая группа подключается молча (клиентские группы)', async () => {
  const { env, sent } = await setup();
  await env.DB.prepare("DELETE FROM bot_settings WHERE k='next_join_mode'").run();
  const G = { id: -100321, type: 'supergroup', title: 'EnerGo' };
  const before = sent.length;
  await handleUpdate(env, { update_id: 77001, my_chat_member: { chat: G, from: { id: 1, first_name: 'Анатолий' }, old_chat_member: { status: 'left' }, new_chat_member: { status: 'member', user: { id: 777, is_bot: true } } } });
  const g = await env.DB.prepare('SELECT mode, auto FROM tg_groups WHERE chat_id=?').bind(G.id).first();
  assert.equal(g.mode, 'cc'); assert.equal(g.auto, 0);
  assert.equal(sent.length, before, 'ни приветствия, ни чего-либо ещё');
});

test('18.12 офисная группа (office): молчит, помнит участников; участник подключается по Start без подтверждения', async () => {
  const { makeEnv } = await import('./fake.mjs');
  const { ensureSchema, resetSchemaFlag } = await import('../src/db.mjs');
  const { handleUpdate } = await import('../src/bot.mjs');
  resetSchemaFlag();
  const { env, sent } = makeEnv();
  const base = env.TG_FAKE;
  env.TG_FAKE = async (m, b) => m === 'getChatMember' ? { ok: true, result: { status: b.user_id === 77 ? 'member' : 'left' } } : base(m, b);
  await ensureSchema(env);
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(1,'Анатолий','admin','Руководство','x')").run();
  await env.DB.prepare("INSERT INTO tg_groups(chat_id,title,department,active,auto,mode,created_at) VALUES(-77,'EnerGo Operational','Руководство',1,0,'office','x')").run();
  await handleUpdate(env, { update_id: 7701, message: { message_id: 1, from: { id: 77, first_name: 'Камардин' }, chat: { id: -77, type: 'supergroup', title: 'EnerGo Operational' }, text: 'Всем привет, станция 21 в порядке' } });
  assert.equal(sent.filter(s => s.chat_id === -77).length, 0, 'в группу ни слова');
  assert.equal((await env.DB.prepare('SELECT name FROM group_members WHERE tg_id=77').first()).name, 'Камардин');
  await handleUpdate(env, { update_id: 7702, message: { message_id: 2, from: { id: 77, first_name: 'Камардин' }, chat: { id: 77, type: 'private' }, text: '/start' } });
  assert.equal((await env.DB.prepare('SELECT role FROM users WHERE tg_id=77').first()).role, 'employee');
  assert.match(sent.filter(s => s.chat_id === 77).at(-1).text, /Вы подключены/);
  assert.match(sent.filter(s => s.chat_id === 1).at(-1).text, /Подключился\(ась\) из группы «EnerGo Operational»: Камардин/);
  // Не участник — по-старому, ждёт подтверждения.
  await handleUpdate(env, { update_id: 7703, message: { message_id: 3, from: { id: 78, first_name: 'Чужой' }, chat: { id: 78, type: 'private' }, text: '/start' } });
  assert.equal((await env.DB.prepare('SELECT role FROM users WHERE tg_id=78').first()).role, 'pending');
});

test('18.12 «Напиши в группу Operational: …» — в личке с кнопкой, в группе по упоминанию сразу; не руководителю нельзя', async () => {
  const { makeEnv, cb } = await import('./fake.mjs');
  const { ensureSchema, resetSchemaFlag } = await import('../src/db.mjs');
  const { handleUpdate } = await import('../src/bot.mjs');
  resetSchemaFlag();
  const { env, sent } = makeEnv(); env.BOT_USERNAME = 'EnerGosdbot';
  await ensureSchema(env);
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(1,'Анатолий','admin','Руководство','x'),(2,'Рушана','employee','Операционный','x')").run();
  await env.DB.prepare("INSERT INTO tg_groups(chat_id,title,department,active,auto,mode,created_at) VALUES(-77,'EnerGo Operational','Руководство',1,0,'office','x')").run();
  await handleUpdate(env, { update_id: 7801, message: { message_id: 1, from: { id: 1, first_name: 'Анатолий' }, chat: { id: 1, type: 'private' }, text: 'Напиши в группу Operational: Коллеги, нажмите Start в @EnerGosdbot' } });
  const pv = sent.filter(s => s.chat_id === 1).at(-1);
  assert.match(pv.text, /Опубликую в «EnerGo Operational»:\n\nКоллеги, нажмите Start/);
  assert.equal(sent.filter(s => s.chat_id === -77).length, 0, 'до кнопки — ничего');
  await handleUpdate(env, cb({ id: 1, name: 'Анатолий' }, pv.reply_markup.inline_keyboard[0][0].callback_data));
  assert.match(sent.filter(s => s.chat_id === -77).at(-1).text, /^Коллеги, нажмите Start/);
  await handleUpdate(env, { update_id: 7802, message: { message_id: 5, from: { id: 1, first_name: 'Анатолий' }, chat: { id: -77, type: 'supergroup', title: 'EnerGo Operational' }, text: '@EnerGosdbot напиши в группу: Тест от Анатолия' } });
  assert.equal(sent.filter(s => s.chat_id === -77).at(-1).text, 'Тест от Анатолия');
  const n = sent.filter(s => s.chat_id === -77).length;
  await handleUpdate(env, { update_id: 7803, message: { message_id: 6, from: { id: 2, first_name: 'Рушана' }, chat: { id: -77, type: 'supergroup', title: 'EnerGo Operational' }, text: '@EnerGosdbot напиши в группу: всем выходной' } });
  assert.equal(sent.filter(s => s.chat_id === -77 && s.method === 'sendMessage').length, n, 'сотрудник не публикует');
});

test('18.12 «Спроси в группе Operational в разделе информационный портал "…"» — публикация в тему, не задача', async () => {
  const { makeEnv, cb } = await import('./fake.mjs');
  const { ensureSchema, resetSchemaFlag } = await import('../src/db.mjs');
  const { handleUpdate } = await import('../src/bot.mjs');
  const { parsePost } = await import('../src/groups.mjs');
  assert.deepEqual(parsePost('Спроси в группе Operational в разделе информационный портал "кто будет пиццу на обед?"'), { header: 'спроси в группе operational в разделе информационный портал ', body: 'кто будет пиццу на обед?', topic: 'информационный портал' });
  assert.equal(parsePost('Санжар, проверь зарядку на EnerGo 17 до завтра'), null);
  resetSchemaFlag();
  const { env, sent } = makeEnv(); env.BOT_USERNAME = 'EnerGosdbot';
  await ensureSchema(env);
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(1,'Анатолий','admin','Руководство','x')").run();
  await env.DB.prepare("INSERT INTO tg_groups(chat_id,title,department,active,auto,mode,created_at) VALUES(-77,'EnerGo Operational','Руководство',1,0,'office','x')").run();
  const dm = (id, text) => handleUpdate(env, { update_id: id, message: { message_id: id, from: { id: 1, first_name: 'Анатолий' }, chat: { id: 1, type: 'private' }, text } });
  // Тема ещё неизвестна — бот объясняет, задачу не заводит.
  await dm(7901, 'Спроси в группе Operational в разделе информационный портал "кто будет пиццу на обед?"');
  assert.match(sent.filter(s => s.chat_id === 1).at(-1).text, /не знаю тему «информационный портал»/);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) n FROM sessions WHERE kind='draft'").first()).n, 0, 'черновика задачи нет');
  // Кто-то пишет в теме (бот видит создание темы) — тема запомнена.
  await handleUpdate(env, { update_id: 7902, message: { message_id: 50, message_thread_id: 12, is_topic_message: true, from: { id: 1, first_name: 'Анатолий' }, chat: { id: -77, type: 'supergroup', title: 'EnerGo Operational', is_forum: true }, text: '@EnerGosdbot привет', reply_to_message: { message_id: 12, forum_topic_created: { name: 'Информационный портал' } } } });
  await dm(7903, 'Спроси в группе Operational в разделе информационный портал "кто будет пиццу на обед?"');
  const pv = sent.filter(s => s.chat_id === 1).at(-1);
  assert.match(pv.text, /Опубликую в «EnerGo Operational», тема «Информационный портал»:\n\nкто будет пиццу на обед\?/);
  await handleUpdate(env, cb({ id: 1, name: 'Анатолий' }, pv.reply_markup.inline_keyboard[0][0].callback_data));
  const out = sent.filter(s => s.chat_id === -77 && s.method === 'sendMessage').at(-1);
  assert.equal(out.text, 'кто будет пиццу на обед?'); assert.equal(out.message_thread_id, 12);
  // Без группы и темы — в единственную офисную группу; двоеточие тоже понимается.
  await dm(7904, 'Напиши в группу: завтра планёрка в 10:00');
  assert.match(sent.filter(s => s.chat_id === 1).at(-1).text, /Опубликую в «EnerGo Operational»:\n\nзавтра планёрка в 10:00/);
});
