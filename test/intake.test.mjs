import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, msg } from './fake.mjs';
import { ensureSchema, resetSchemaFlag } from '../src/db.mjs';
import { handleUpdate } from '../src/bot.mjs';

const G = { id: -100555, type: 'supergroup', title: 'EnerGo - прочие заявки' };
let n = 50000;
const gm = (text, from, extra = {}) => ({ update_id: ++n, message: { message_id: n, from, chat: G, text, ...extra } });
async function setup() {
  resetSchemaFlag(); const { env, sent } = makeEnv(); env.BOT_USERNAME = 'EnerGosdbot'; env.ADMIN_TELEGRAM_ID = '1';
  await ensureSchema(env); await handleUpdate(env, msg({ id: 1, name: 'Анатолий' }, '/start'));
  const now = new Date().toISOString();
  for (const [id, nm, role, d] of [[7, 'Алибек', 'manager', 'Продукт/IT'], [8, 'Озод', 'manager', 'Развитие'], [9, 'Асад', 'admin', 'Операционный'], [10, 'Виктор', 'admin', 'Операционный']])
    await env.DB.prepare('INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(?,?,?,?,?)').bind(id, nm, role, d, now).run();
  await env.DB.prepare("INSERT INTO tg_groups(chat_id,title,department,active,mode,created_at) VALUES(?,?,'Продукт/IT',1,'intake',?)").bind(G.id, G.title, now).run();
  return { env, sent };
}

test('Прочие заявки: заявка → задача по маршруту в личку, в группу ни слова; продолжение и ответ — в историю', async () => {
  const { env, sent } = await setup();
  const op = { id: 500, first_name: 'Оператор' };
  const a = gm('Клиент сообщает: EnerGo 44 станция не работает, экран не горит, номер +998 90 123 45 67', op);
  await handleUpdate(env, a);
  await handleUpdate(env, gm('коннектор 2', op));
  await handleUpdate(env, gm('Перезагрузил удалённо, проверьте', { id: 7, first_name: 'Alibek' }, { reply_to_message: { message_id: a.message.message_id } }));
  await handleUpdate(env, gm('Клиент просит вернуть деньги за незавершённую зарядку, списали дважды', { id: 501, first_name: 'Другой' }));
  assert.equal(sent.filter(s => s.chat_id === G.id).length, 0, 'в группу ничего');
  const t = (await env.DB.prepare('SELECT * FROM tickets ORDER BY id').all()).results;
  assert.equal(t.length, 2);
  assert.equal(t[0].assignee_id, 7); assert.equal(t[0].next_assignee, 8); assert.equal(t[0].station, 'EnerGo 44');
  assert.doesNotMatch(t[0].description, /123 45 67/);
  assert.equal(t[1].assignee_id, 9); assert.equal(t[1].author_id, 10);
  const ev = (await env.DB.prepare('SELECT detail FROM events WHERE ticket_id=? AND event_type=?').bind(t[0].id, 'note').all()).results.map(e => e.detail).join('\n');
  assert.match(ev, /коннектор 2/); assert.match(ev, /Перезагрузил/);
  assert.ok(sent.some(s => s.chat_id === 7 && /Заявка/.test(s.text || '')));
});

test('Заявка на установку станции: задачи нет, фиксируем кто взял и итог', async () => {
  const { env, sent } = await setup();
  const a = gm('Здравствуйте, хотим установить зарядную станцию у нашего ТЦ, кто может связаться?', { id: 600, first_name: 'Клиент' });
  await handleUpdate(env, a);
  await handleUpdate(env, gm('Беру, позвоню сегодня', { id: 8, first_name: 'Ozod' }, { reply_to_message: { message_id: a.message.message_id } }));
  await handleUpdate(env, gm('Созвонились, встреча в пятницу', { id: 10, first_name: 'Victor' }, { reply_to_message: { message_id: a.message.message_id } }));
  assert.equal((await env.DB.prepare('SELECT COUNT(*) c FROM tickets').first()).c, 0);
  const l = await env.DB.prepare('SELECT * FROM intake_leads').first();
  assert.equal(l.taken_by, 'Ozod'); assert.ok(l.taken_at); assert.match(l.result, /пятницу/);
  assert.equal(sent.filter(s => s.chat_id === G.id).length, 0);
});
