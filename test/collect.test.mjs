import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, msg } from './fake.mjs';
import { ensureSchema, resetSchemaFlag } from '../src/db.mjs';
import { handleUpdate, send, fmt } from '../src/bot.mjs';
import { runJobs, JOBS_SCHEMA, SEED_JOBS } from '../src/jobs.mjs';
import { resetDirCache } from '../src/teamdir.mjs';

function kv(init = {}) { const m = new Map(Object.entries(init)); return { m, async get(k, t) { const v = m.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, async put(k, v, o) { m.set(k, v); m.set(k + '#meta', JSON.stringify(o?.metadata || {})); } }; }

test('Поручение ask: запрос по почте → личка; ответы и файлы сохраняются, задачи не заводятся; «всё» закрывает', async () => {
  resetSchemaFlag(); resetDirCache();
  const { env, sent } = makeEnv();
  const dir = { people: [{ email: 'boss@x', tg: 1, desk_admin: true, role: 'head', dept: 'Руководство', name: 'Анатолий' }, { email: 'A.Kussainov@x', tg: 60, role: 'employee', dept: 'Продукт и IT', name: 'Алибек' }] };
  env.SITE_DATA = kv({ 'team:dir': JSON.stringify(dir) });
  const base = env.TG_FAKE;
  env.TG_FAKE = async (method, body) => method === 'getFile' ? { ok: true, result: { file_path: 'docs/tz.pdf' } } : base(method, body);
  env.TG_FILE_FAKE = async () => ({ ok: true, arrayBuffer: async () => new TextEncoder().encode('PDF').buffer });
  await ensureSchema(env); await env.DB.prepare(JOBS_SCHEMA).run();
  await env.DB.prepare('INSERT INTO bot_jobs(kind,payload,created_at) VALUES(?,?,?)').bind('ask', JSON.stringify({ email: 'a.kussainov@x', topic: 'crm-kc', text: 'Алибек, привет! Пришлите ТЗ <CRM>.', days: 7 }), new Date().toISOString()).run();
  await runJobs(env, { send, fmt });
  const r = JSON.parse((await env.DB.prepare('SELECT result FROM bot_jobs').first()).result);
  assert.equal(r.ok, true); assert.equal(r.tg_id, 60);
  assert.match(sent.filter(s => s.chat_id === 60).at(-1).text, /Пришлите ТЗ &lt;CRM&gt;/);

  await handleUpdate(env, msg({ id: 60, name: 'Алибек' }, 'Поставь Виктору задачу: вот скрипт оператора'));
  assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM tickets').first()).n, 0, 'задача не заведена');
  assert.match(sent.at(-1).text, /Сохранил/);
  await handleUpdate(env, { update_id: 9001, message: { message_id: 9001, from: { id: 60, first_name: 'Алибек' }, chat: { id: 60, type: 'private' }, document: { file_id: 'F1', file_name: 'ТЗ CRM.pdf', mime_type: 'application/pdf', file_size: 3 } } });
  const it = await env.DB.prepare("SELECT * FROM collect_items WHERE kind='document'").first();
  assert.equal(it.stored, `kbin:crm-kc:${it.id}`); assert.ok(env.SITE_DATA.m.get(it.stored));
  assert.match(sent.at(-1).text, /«ТЗ CRM.pdf»/);
  // 18.12: голосовое — распознаётся в текст, текст в базе и в KV сайта.
  env.AI = { run: async () => ({}) }; env.STT_FAKE = async () => 'Процесс возврата: оператор проверяет сессию в CRM и оформляет возврат';
  await handleUpdate(env, { update_id: 9010, message: { message_id: 9010, from: { id: 60, first_name: 'Алибек' }, chat: { id: 60, type: 'private' }, voice: { file_id: 'V1', duration: 40, mime_type: 'audio/ogg', file_size: 3 } } });
  const v = await env.DB.prepare("SELECT * FROM collect_items WHERE kind='voice'").first();
  assert.match(v.text, /Процесс возврата/); assert.match(env.SITE_DATA.m.get(`kbin:crm-kc:${v.id}:text`), /оформляет возврат/);
  assert.match(sent.at(-1).text, /Сохранил голосовое\.\n🎤 Распознал: «Процесс возврата/);
  delete env.AI; delete env.STT_FAKE;
  // альбом: один ответ
  const before = sent.length;
  for (const id of [9002, 9003]) await handleUpdate(env, { update_id: id, message: { message_id: id, media_group_id: 'G', from: { id: 60 }, chat: { id: 60, type: 'private' }, photo: [{ file_id: 'p' + id, file_size: 3 }] } });
  assert.equal(sent.filter((s, i) => i >= before && s.method === 'sendMessage').length, 1);

  await handleUpdate(env, msg({ id: 60, name: 'Алибек' }, 'всё'));
  assert.match(sent.at(-1).text, /Спасибо! Получил 5/);
  assert.ok((await env.DB.prepare('SELECT closed_at FROM collect_asks WHERE tg_id=60').first()).closed_at);
});

test('Поручение ask без Telegram: понятная ошибка', async () => {
  resetSchemaFlag(); resetDirCache();
  const { env } = makeEnv();
  env.SITE_DATA = kv({ 'team:dir': JSON.stringify({ people: [{ email: 'b@x', tg: 1, desk_admin: true }] }) });
  await ensureSchema(env); await env.DB.prepare(JOBS_SCHEMA).run();
  await env.DB.prepare('INSERT INTO bot_jobs(kind,payload,created_at) VALUES(?,?,?)').bind('ask', JSON.stringify({ email: 'nobody@x', text: 'x' }), new Date().toISOString()).run();
  await runJobs(env, { send, fmt });
  assert.match((await env.DB.prepare('SELECT result FROM bot_jobs').first()).result, /нет Telegram ID/);
});

test('Разовое поручение из кода ставится один раз и только в боевом боте', async () => {
  resetSchemaFlag(); resetDirCache();
  const { env, sent } = makeEnv(); env.PAY_CHAT_ID = '-1';
  env.SITE_DATA = kv({ 'team:dir': JSON.stringify({ people: [{ email: 'b@x', tg: 1, desk_admin: true }, { email: 'a.kussainov@energocharge.uz', tg: 60 }] }) });
  for (let i = 0; i < 6; i++) await runJobs(env, { send, fmt });
  assert.equal((await env.DB.prepare("SELECT COUNT(*) n FROM bot_jobs WHERE kind='ask'").first()).n, SEED_JOBS.filter(j => j.kind === 'ask').length);
  const toA = sent.filter(s => s.chat_id === 60 && s.method === 'sendMessage');
  assert.equal(toA.length, 3, 'запрос 12.12, напоминание 16.12 и про голосовые 18.12, без повторов');
  assert.match(toA[0].text, /OCPI/); assert.match(toA[1].text, /Напоминаю/); assert.match(toA[2].text, /голосовыми/);
});

test('Без Telegram на сайте: находит по имени в боте, двусмысленность — ошибка', async () => {
  const { tgByName } = await import('../src/collect.mjs');
  resetSchemaFlag();
  const { env } = makeEnv(); await ensureSchema(env);
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(70,'Alibek K','employee','IT','x'),(71,'Виктор','admin','Р','x')").run();
  assert.equal(await tgByName(env, ['алибек', 'alibek']), 70);
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(72,'Алибек Другой','employee','IT','x')").run();
  assert.equal(await tgByName(env, ['алибек', 'alibek']), null);
});

test('Поручение ask с файлом: текст, затем документ из KV сайта; имя из Telegram в итоге', async () => {
  resetSchemaFlag(); resetDirCache();
  const { env, sent } = makeEnv();
  env.SITE_DATA = kv({ 'team:dir': JSON.stringify({ people: [{ email: 'boss@x', tg: 1, desk_admin: true }] }), });
  env.FILES_FAKE = { 'x.pdf': new TextEncoder().encode('PDF').buffer };
  const base = env.TG_FAKE, calls = [];
  env.TG_FAKE = async (method, body) => { calls.push([method, body]); return method === 'getChat' ? { ok: true, result: { first_name: body.chat_id === 70 ? 'Сухроб' : 'Клиент' } } : method === 'sendDocument' ? { ok: true, result: { message_id: 77 } } : base(method, body); };
  await ensureSchema(env); await env.DB.prepare(JOBS_SCHEMA).run();
  await env.DB.prepare('INSERT INTO bot_jobs(kind,payload,created_at) VALUES(?,?,?)').bind('ask', JSON.stringify({ candidates: [71, 70], expect: ['сухроб', 'suhrob'], topic: 'test-sukhrob', text: 'Тестовая задача', days: 7, doc: { file: 'x.pdf', name: 'Сравнение.pdf', caption: 'Файл' } }), new Date().toISOString()).run();
  await runJobs(env, { send, fmt });
  const r = JSON.parse((await env.DB.prepare('SELECT result FROM bot_jobs').first()).result);
  assert.equal(r.ok, true); assert.equal(r.tg_id, 70); assert.equal(r.name, 'Сухроб'); assert.equal(r.doc.ok, true); assert.equal(r.doc.message_id, 77);
  const order = calls.map(c => c[0]).filter(m => m !== 'getChatMember');
  assert.ok(order.indexOf('sendMessage') < order.indexOf('sendDocument'), 'сначала текст, потом файл');
  assert.equal(calls.find(c => c[0] === 'sendDocument')[1].name, 'Сравнение.pdf');
  assert.ok(await env.DB.prepare('SELECT 1 FROM collect_asks WHERE tg_id=70 AND closed_at IS NULL').first(), 'приём ответов открыт');
});

test('Поручение ask с кандидатами: никто не подошёл по имени — ничего не отправлено', async () => {
  resetSchemaFlag(); resetDirCache();
  const { env, sent } = makeEnv();
  env.SITE_DATA = kv({ 'team:dir': JSON.stringify({ people: [{ email: 'boss@x', tg: 1, desk_admin: true }] }) });
  const base = env.TG_FAKE;
  env.TG_FAKE = async (method, body) => method === 'getChat' ? { ok: true, result: { first_name: 'Клиент' } } : base(method, body);
  await ensureSchema(env); await env.DB.prepare(JOBS_SCHEMA).run();
  await env.DB.prepare('INSERT INTO bot_jobs(kind,payload,created_at) VALUES(?,?,?)').bind('ask', JSON.stringify({ candidates: [71], expect: ['сухроб'], topic: 't', text: 'x' }), new Date().toISOString()).run();
  const n = sent.length;
  await runJobs(env, { send, fmt });
  const r = JSON.parse((await env.DB.prepare('SELECT result FROM bot_jobs').first()).result);
  assert.equal(r.ok, false); assert.deepEqual(r.seen, ['71:Клиент']); assert.equal(sent.length, n);
});

test('Поручение ticket: задача без сообщений; ответ → в работе, «всё» → на проверке', async () => {
  resetSchemaFlag(); resetDirCache();
  const { env, sent } = makeEnv();
  env.SITE_DATA = kv({ 'team:dir': JSON.stringify({ people: [{ email: 'boss@x', tg: 1, desk_admin: true }] }) });
  await ensureSchema(env); await env.DB.prepare(JOBS_SCHEMA).run();
  await env.DB.prepare('INSERT INTO bot_jobs(kind,payload,created_at) VALUES(?,?,?)').bind('ask', JSON.stringify({ tg_id: 70, topic: 't', text: 'Задача' }), new Date().toISOString()).run();
  await env.DB.prepare('INSERT INTO bot_jobs(kind,payload,created_at) VALUES(?,?,?)').bind('ticket', JSON.stringify({ tg_id: 70, name: 'Сухроб', title: 'Тест', author_id: 1, due_at: '2026-12-21T13:00:00.000Z', collect: true }), new Date().toISOString()).run();
  await runJobs(env, { send, fmt });
  const n = sent.length;
  const t = await env.DB.prepare('SELECT * FROM tickets').first();
  assert.equal(t.assignee_id, 70); assert.equal(t.status, 'new');
  await handleUpdate(env, msg({ id: 70, name: 'Сухроб' }, 'Пункт 1 есть, пункт 2 нет'));
  assert.equal((await env.DB.prepare('SELECT status FROM tickets').first()).status, 'in_progress');
  await handleUpdate(env, { update_id: 9101, message: { message_id: 9101, from: { id: 70, first_name: 'Сухроб' }, chat: { id: 70, type: 'private' }, text: 'всё' } });
  assert.equal((await env.DB.prepare('SELECT status FROM tickets').first()).status, 'review');
  assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM tickets').first()).n, 1, 'из ответов задачи не заводятся');
  assert.ok(sent.length >= n);
});

test('Рабочие сообщения про станции и ответы на другие сообщения бота в сбор не попадают', async () => {
  const { forCollect } = await import('../src/collect.mjs');
  assert.equal(forCollect({ text: 'По EnerGo 83 - кнопку отжали' }), false);
  assert.equal(forCollect({ text: 'По EG-0042 сделано' }), false);
  assert.equal(forCollect({ text: 'Скрипт оператора: здравствуйте, чем помочь' }), true);
  assert.equal(forCollect({ text: 'ок', reply_to_message: { text: '📊 Сводка Energo-Tech' } }), false);
  assert.equal(forCollect({ text: 'вот ТЗ', reply_to_message: { text: 'Мы наполняем базу знаний Service Desk' } }), true);
  assert.equal(forCollect({ document: { file_id: 'x' } }), true);
});

test('18.12: пока приём открыт, по теме задания бот берёт и из группы (тихо, подтверждение в личку); станции — нет', async () => {
  resetSchemaFlag(); resetDirCache();
  const { env, sent } = makeEnv();
  await ensureSchema(env);
  const { ask } = await import('../src/collect.mjs');
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(60,'Алибек','manager','Продукт/IT','x')").run();
  await env.DB.prepare("INSERT INTO tg_groups(chat_id,title,department,active,created_at) VALUES(-500,'EnerGo Express','Руководство',1,'x')").run();
  await ask(env, { tg_id: 60, topic: 'crm-kc', text: 'пришлите процессы', days: 7 }, { send });
  const g = (id, text) => ({ update_id: id, message: { message_id: id, from: { id: 60, first_name: 'Алибек' }, chat: { id: -500, type: 'supergroup', title: 'EnerGo Express' }, text } });
  await handleUpdate(env, g(9501, 'не все процессы есть, которые бот просит'));
  await handleUpdate(env, g(9502, 'По EnerGo 21 Камардин съездит'));
  const items = (await env.DB.prepare('SELECT text FROM collect_items').all()).results;
  assert.equal(items.length, 1); assert.match(items[0].text, /\[группа «EnerGo Express»\] не все процессы есть/);
  assert.match(sent.filter(s => s.chat_id === 60).at(-1).text, /Сохранил из группы «EnerGo Express»/);
  assert.equal(sent.filter(s => s.chat_id === -500).length, 0, 'в группу ничего не пишем');
});
