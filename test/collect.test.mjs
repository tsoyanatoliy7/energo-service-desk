import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, msg } from './fake.mjs';
import { ensureSchema, resetSchemaFlag } from '../src/db.mjs';
import { handleUpdate, send, fmt } from '../src/bot.mjs';
import { runJobs, JOBS_SCHEMA } from '../src/jobs.mjs';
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
  // альбом: один ответ
  const before = sent.length;
  for (const id of [9002, 9003]) await handleUpdate(env, { update_id: id, message: { message_id: id, media_group_id: 'G', from: { id: 60 }, chat: { id: 60, type: 'private' }, photo: [{ file_id: 'p' + id, file_size: 3 }] } });
  assert.equal(sent.filter((s, i) => i >= before && s.method === 'sendMessage').length, 1);

  await handleUpdate(env, msg({ id: 60, name: 'Алибек' }, 'всё'));
  assert.match(sent.at(-1).text, /Спасибо! Получил 4/);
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
  await runJobs(env, { send, fmt }); await runJobs(env, { send, fmt });
  assert.equal((await env.DB.prepare("SELECT COUNT(*) n FROM bot_jobs WHERE kind='ask'").first()).n, 1);
  assert.equal(sent.filter(s => s.chat_id === 60).length, 1);
  assert.match(sent.find(s => s.chat_id === 60).text, /OCPI/);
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
