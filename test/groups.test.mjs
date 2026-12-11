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
