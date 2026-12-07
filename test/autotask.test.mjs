import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './fake.mjs';
import { ensureSchema, resetSchemaFlag } from '../src/db.mjs';
import { handleUpdate } from '../src/bot.mjs';
import { looksLikeTask } from '../src/autotask.mjs';
import { chase } from '../src/cron.mjs';

const G = { id: -100777, type: 'supergroup', title: 'EnerGo Express 🚀' };
const BOSS = { id: 1, first_name: 'Anatoliy', last_name: 'Tsoy' }, RU = { id: 2, first_name: 'Рушана' }, AS = { id: 3, first_name: 'Асадбек' };
let n = 7000;
const gm = (from, text, extra = {}) => ({ update_id: ++n, message: { message_id: n, from, chat: G, text, ...extra } });
const gcb = (from, data, mid = 1) => ({ update_id: ++n, callback_query: { id: 'q' + n, from, data, message: { message_id: mid, chat: G } } });
async function setup(ai) {
  resetSchemaFlag();
  const { env, sent } = makeEnv(); env.BOT_USERNAME = 'EnerGosdbot'; env.ADMIN_TELEGRAM_ID = '1';
  env.TASK_AI_FAKE = ai || (async ({ text }) => /пост/.test(text) ? { task: true, confidence: 0.9, assignee: 'Рушана', title: 'Подготовить пост к акции', due: 'до пятницы', priority: 'P2' } : { task: false, confidence: 0.1 });
  await ensureSchema(env);
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(1,'Анатолий','admin','Руководство',?)").bind(new Date().toISOString()).run();
  await env.DB.prepare("INSERT INTO tg_groups(chat_id,title,department,active,auto,allday,created_at) VALUES(?,?,?,1,1,1,?)").bind(G.id, G.title, 'Руководство', new Date().toISOString()).run();
  await handleUpdate(env, gm(RU, 'всем привет')); // Рушана пишет в группе — бот заводит её сам
  return { env, sent };
}
const tickets = env => env.DB.prepare('SELECT * FROM tickets').all().then(r => r.results);
const msgs = (sent, chat) => sent.filter(s => s.method === 'sendMessage' && s.chat_id === chat);

test('Фильтр: болтовня и «ок» — не задача', () => {
  assert.ok(!looksLikeTask('ок', { people: [1] }));
  assert.ok(!looksLikeTask('как прошла встреча вчера?', { people: [] }));
  assert.ok(looksLikeTask('Рушана, подготовь пост к акции до пятницы', { people: [1] }));
});
test('Анатолий пишет без упоминания → задача создана сразу, карточка в группе, исполнителю в личку', async () => {
  const { env, sent } = await setup();
  assert.ok(await env.DB.prepare('SELECT 1 FROM users WHERE tg_id=2').first(), 'участник заведён');
  await handleUpdate(env, gm(BOSS, 'Рушана, подготовь пост к акции до пятницы'));
  const [t] = await tickets(env);
  assert.equal(t.assignee_id, 2); assert.equal(t.author_id, 1); assert.equal(String(t.group_id), String(G.id));
  assert.match(msgs(sent, G.id).at(-1).text, /Записал EG-0001: Рушана · Подготовить пост к акции/);
  assert.match(msgs(sent, 2).at(-1).text, /Вам задача/);
  await handleUpdate(env, gm(BOSS, 'Рушана, как настроение?'));
  assert.equal((await tickets(env)).length, 1, 'болтовня — молчим');
  const kb0 = msgs(sent, G.id).at(-1).reply_markup.inline_keyboard.flat();
  assert.ok(kb0.some(b => b.callback_data.endsWith(':du:d1')), 'срок не указан — бот спрашивает кнопками');
  const tok = kb0.find(b => b.callback_data.endsWith(':undo')).callback_data;
  await handleUpdate(env, gcb(RU, tok));
  assert.equal((await tickets(env))[0].status, 'new', 'отменить может только автор или админ');
  await handleUpdate(env, gcb(BOSS, tok));
  assert.equal((await tickets(env))[0].status, 'closed');
});
test('Пишет сотрудник → не задача (ставят только руководители); неуверенно → «Похоже на задачу», создаётся после «Создать»', async () => {
  const { env, sent } = await setup(async () => ({ task: true, confidence: 0.6, assignee: 'Рушана', title: 'Согласовать макет', due: 'завтра', priority: 'P2' }));
  const before = msgs(sent, G.id).length;
  await handleUpdate(env, gm(RU, 'Анатолий, нужно согласовать макет завтра'));
  assert.equal(msgs(sent, G.id).length, before, 'сотрудник задачи не ставит — бот молчит');
  await handleUpdate(env, gm(BOSS, 'Рушана, нужно согласовать макет завтра'));
  assert.equal((await tickets(env)).length, 0);
  const card = msgs(sent, G.id).at(-1);
  assert.match(card.text, /Похоже на задачу: Рушана · Согласовать макет/);
  await handleUpdate(env, gcb(BOSS, card.reply_markup.inline_keyboard[0][0].callback_data));
  assert.equal((await tickets(env)).length, 1);
});
test('Ответ «готово» исполнителя на карточку → на проверку; группа 24/7 — напоминания ночью', async () => {
  const { env, sent } = await setup();
  await handleUpdate(env, gm(BOSS, 'Рушана, подготовь пост к акции до пятницы'));
  const NIGHT = Date.UTC(2026, 11, 7, 20, 0); // 01:00 Ташкент
  await env.DB.prepare('UPDATE tickets SET created_at=?').bind(new Date(NIGHT - 2 * 3600e3).toISOString()).run();
  assert.equal((await chase(env, NIGHT)).nudged, 1);
  const card = msgs(sent, G.id).at(-1);
  await handleUpdate(env, gm(RU, 'готово, выложила', { reply_to_message: { message_id: 1, from: { id: 999, is_bot: true, username: 'EnerGosdbot' }, text: card.text } }));
  assert.equal((await tickets(env))[0].status, 'review');
});

test('Сверка раз в 5 минут: ИИ не ответил сразу — сверка заводит задачу один раз, без дублей', async () => {
  let calls = 0;
  const { env, sent } = await setup(async () => (++calls === 1 ? null : { task: true, confidence: 0.9, assignee: 'Рушана', title: 'Подготовить пост к акции', due: 'завтра', priority: 'P2' }));
  env.AI = null;
  const { sweepGroups } = await import('../src/autotask.mjs');
  const { send, notifyAssignee, fmt } = await import('../src/bot.mjs');
  await handleUpdate(env, gm(BOSS, 'Рушана, подготовь пост к акции завтра'));
  assert.equal((await tickets(env)).length, 0, 'ИИ сбой — сразу не создано');
  const later = Date.now() + 2 * 60e3;
  assert.equal((await sweepGroups(env, { send, notifyAssignee, fmt }, later)).made, 1);
  assert.equal((await tickets(env)).length, 1);
  assert.equal((await sweepGroups(env, { send, notifyAssignee, fmt }, later)).checked, 0, 'повторно не разбирает');
  assert.equal((await tickets(env)).length, 1);
});
