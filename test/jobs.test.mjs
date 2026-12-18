import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './fake.mjs';
import { ensureSchema, resetSchemaFlag } from '../src/db.mjs';
import { handleUpdate, send, fmt } from '../src/bot.mjs';
import { runJobs, JOBS_SCHEMA } from '../src/jobs.mjs';

const G = -100555;
test('Поручение remind: задачи созданы, в группу напоминание с отметкой и кнопками; кнопка «Взять» в группе работает', async () => {
  resetSchemaFlag();
  const { env, sent } = makeEnv(); env.BOT_USERNAME = 'EnerGosdbot';
  await ensureSchema(env); await env.DB.prepare(JOBS_SCHEMA).run();
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(1,'Анатолий','admin','Руководство',?)").bind(new Date().toISOString()).run();
  const due = new Date(Date.now() + 864e5).toISOString();
  await env.DB.prepare('INSERT INTO bot_jobs(kind,payload,created_at) VALUES(?,?,?)').bind('remind', JSON.stringify({ chat_id: G, tg_id: 50, name: 'Озод', author_id: 1, intro: 'напоминание по задачам развития', tasks: [{ title: 'Реестр договоров', due_at: due }, { title: 'Статус локаций', due_at: due, note: 'не начата' }] }), new Date().toISOString()).run();
  assert.equal(await runJobs(env, { send, fmt }), 1);
  assert.equal(await runJobs(env, { send, fmt }), 0, 'второй раз не выполняет');
  const m = sent.filter(s => s.method === 'sendMessage' && s.chat_id === G).at(-1);
  assert.match(m.text, /tg:\/\/user\?id=50">Озод<\/a>/);
  assert.match(m.text, /EG-0001<\/b> · Реестр договоров[\s\S]*EG-0002/);
  assert.equal(m.reply_markup.inline_keyboard.length, 2);
  await handleUpdate(env, { update_id: 1, callback_query: { id: 'q', from: { id: 50, first_name: 'Озод' }, data: 't:1:take', message: { message_id: 9, chat: { id: G, type: 'supergroup' } } } });
  assert.equal((await env.DB.prepare('SELECT status FROM tickets WHERE id=1').first()).status, 'in_progress');
  assert.match(sent.filter(s => s.chat_id === 1).at(-1).text, /Озод взял\(а\) в работу/);
  await handleUpdate(env, { update_id: 2, callback_query: { id: 'q2', from: { id: 77, first_name: 'Чужой' }, data: 't:2:take', message: { message_id: 9, chat: { id: G, type: 'supergroup' } } } });
  assert.equal((await env.DB.prepare('SELECT status FROM tickets WHERE id=2').first()).status, 'new');
});

test('Поручение cleanup: удаляет только свои сообщения, кроме keep', async () => {
  resetSchemaFlag();
  const { env } = makeEnv();
  const calls = [];
  env.TG_FAKE = async (method, body) => {
    calls.push([method, body.message_id]);
    if (method === 'editMessageReplyMarkup') return body.message_id % 2 ? { ok: false, description: 'Bad Request: message is not modified' } : { ok: false, description: "Bad Request: message can't be edited" };
    return { ok: true };
  };
  await ensureSchema(env); await env.DB.prepare(JOBS_SCHEMA).run();
  await env.DB.prepare('INSERT INTO bot_jobs(kind,payload,created_at) VALUES(?,?,?)').bind('cleanup', JSON.stringify({ chat_id: -1, from: 1, to: 6, keep: [3] }), new Date().toISOString()).run();
  await runJobs(env, { send, fmt });
  assert.deepEqual(calls.filter(c => c[0] === 'deleteMessage').map(c => c[1]), [1, 5]);
});

test('Поручение post: только в рабочую группу, в тихую — отказ', async () => {
  const { makeEnv } = await import('./fake.mjs');
  const { ensureSchema, resetSchemaFlag } = await import('../src/db.mjs');
  const { runJobs } = await import('../src/jobs.mjs');
  resetSchemaFlag(); const { env, sent } = makeEnv(); await ensureSchema(env);
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO tg_groups(chat_id,title,department,active,mode,created_at) VALUES(-1,'Express','Руководство',1,NULL,?),(-2,'Клиенты','Общее',1,'cc',?)").bind(now, now).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS bot_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, done_at TEXT, result TEXT)`).run();
  await env.DB.prepare("INSERT INTO bot_jobs(kind,payload,created_at) VALUES('post',?,?),('post',?,?)").bind(JSON.stringify({ chat_id: -1, text: 'Объявление' }), now, JSON.stringify({ chat_id: -2, text: 'Нельзя' }), now).run();
  await runJobs(env, { send: (await import('../src/bot.mjs')).send, fmt: x => x });
  assert.ok(sent.some(s => s.chat_id === -1 && s.text === 'Объявление'));
  assert.ok(!sent.some(s => s.chat_id === -2));
});

test('Поручение close: задача закрыта тихо, время выполнения записано; «EG-16 закрыта» — это сдача, а не комментарий', async () => {
  const { intentOf } = await import('../src/nlu.mjs');
  resetSchemaFlag();
  const { env, sent } = makeEnv();
  await ensureSchema(env);
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,created_at) VALUES(1,'A','admin','2026-12-13T00:00:00Z')").run();
  await env.DB.prepare("INSERT INTO tickets(id,title,description,due_at,author_id,assignee_id,status,created_at,updated_at,accepted_at) VALUES(16,'x','y','2026-12-11T13:00:00Z',1,1,'in_progress','2026-12-13T16:21:01Z','2026-12-13T17:26:00Z','2026-12-13T17:25:59Z')").run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS bot_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, done_at TEXT, result TEXT)').run();
  await env.DB.prepare("INSERT INTO bot_jobs(kind,payload,created_at) VALUES('close',?, '2026-12-18T00:00:00Z')").bind(JSON.stringify({ ticket_id: 16, actor_id: 1, done_at: '2026-12-13T17:26:32.460Z', note: 'n' })).run();
  const n = sent.length;
  await runJobs(env, { send: async () => ({ ok: true }), fmt: x => x });
  const t = await env.DB.prepare('SELECT * FROM tickets WHERE id=16').first();
  assert.equal(t.status, 'closed'); assert.equal(t.done_at, '2026-12-13T17:26:32.460Z'); assert.ok(t.closed_at);
  assert.equal(sent.length, n, 'никому не пишем');
  assert.equal(intentOf('EG-0016 закрыта, не нужно ее постоянно подсвечивать', {}).kind, 'ticket_done');
  assert.equal(intentOf('Задача EG-0016 закрыта', {}).kind, 'ticket_done');
});
