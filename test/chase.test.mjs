import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, msg, cb } from './fake.mjs';
import { ensureSchema, resetSchemaFlag } from '../src/db.mjs';
import { handleUpdate } from '../src/bot.mjs';
import { chase, workHours } from '../src/cron.mjs';

const BOSS = { id: 1, name: 'Виктор' }, RUSH = { id: 2, name: 'Рушана' }, MGR = { id: 4, name: 'Озод' };
const H = 3600e3, DAY = Date.UTC(2026, 11, 7, 5, 0); // 10:00 Ташкент
async function setup() {
  resetSchemaFlag();
  const { env, sent } = makeEnv(); env.BOT_USERNAME = 'EnerGosdbot';
  await ensureSchema(env);
  const now = new Date().toISOString();
  for (const [id, n, role, d] of [[1, 'Виктор', 'admin', 'Операционный'], [2, 'Рушана', 'employee', 'Операционный'], [4, 'Озод', 'manager', 'Операционный']])
    await env.DB.prepare('INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(?,?,?,?,?)').bind(id, n, role, d, now).run();
  return { env, sent };
}
const to = (sent, id) => sent.filter(s => s.method === 'sendMessage' && s.chat_id === id);
const token = s => s.reply_markup.inline_keyboard.flat().find(b => b.callback_data.startsWith('c:')).callback_data.slice(2);
async function create(env, sent) {
  await handleUpdate(env, msg(BOSS, 'Поставь Рушане подготовить пост к акции завтра'));
  await handleUpdate(env, cb(BOSS, 'c:' + token(to(sent, 1).at(-1))));
  return env.DB.prepare('SELECT * FROM tickets WHERE id=1').first();
}
const age = (env, h) => env.DB.prepare('UPDATE tickets SET created_at=?, updated_at=? WHERE id=1').bind(new Date(DAY - h * H).toISOString(), new Date(DAY - h * H).toISOString()).run();

test('Полный путь: доставка → взяла (постановщик узнаёт) → сдала → принята; история с временем', async () => {
  const { env, sent } = await setup();
  await create(env, sent);
  assert.match(to(sent, 2).at(-1).text, /Вам задача/);
  assert.match(to(sent, 1).at(-1).text, /отправил: Рушана[\s\S]*История:[\s\S]*Поставлена/);
  await handleUpdate(env, cb(RUSH, 't:1:take'));
  assert.match(to(sent, 1).at(-1).text, /Рушана взял\(а\) в работу: EG-0001/);
  await handleUpdate(env, cb(RUSH, 't:1:review'));
  assert.match(to(sent, 2).at(-1).text, /Напишите, что сделано/, 'кнопка без результата — бот просит результат');
  await handleUpdate(env, msg(RUSH, 'По EG-0001 сделано: пост опубликован'));
  assert.match(to(sent, 1).at(-1).text, /на проверке/);
  await handleUpdate(env, cb(BOSS, 't:1:accept'));
  const t = await env.DB.prepare('SELECT * FROM tickets WHERE id=1').first();
  assert.equal(t.status, 'closed'); assert.ok(t.closed_at);
  const card = to(sent, 1).at(-1).text;
  for (const s of ['Поставлена', 'Принял(а) в работу', 'Сдал(а) на проверку', 'Принята, закрыта']) assert.ok(card.includes(s), s);
  // Два таймера (16.12): постановка → выполнение и принятие → выполнение.
  assert.ok(t.accepted_at && t.done_at, 'время принятия и выполнения записано');
  assert.ok(t.created_at <= t.accepted_at && t.accepted_at <= t.done_at);
  assert.match(card, /⏱ С постановки: \d+ мин\n⏱ С принятия: \d+ мин/);
  assert.match(to(sent, 2).at(-1).text, /Принято/);
});

test('Не доставлено (не нажал Start): постановщик предупреждён, бот доставит позже сам', async () => {
  const { env, sent } = await setup();
  const ok = env.TG_FAKE;
  env.TG_FAKE = async (m, b) => (m === 'sendMessage' && b.chat_id === 2 ? (sent.push({ method: m, ...b, failed: true }), { ok: false, description: 'Forbidden: bot can\'t initiate conversation' }) : ok(m, b));
  await create(env, sent);
  assert.match(to(sent, 1).at(-1).text, /Не доставил: Рушана/);
  await chase(env, DAY);
  assert.equal(to(sent, 1).filter(s => /Не доставил/.test(s.text)).length, 1, 'автора не спамим');
  env.TG_FAKE = ok;
  const r = await chase(env, DAY);
  assert.equal(r.delivered, 1);
  assert.match(to(sent, 1).at(-1).text, /доставлена: Рушана/);
});

test('Не взяла: через час напоминание, через 3 часа эскалация постановщику и руководителю; ночью тишина', async () => {
  const { env, sent } = await setup();
  await create(env, sent);
  await age(env, 0.5); assert.equal((await chase(env, DAY)).nudged, 0);
  await age(env, 1.5); assert.equal((await chase(env, DAY)).nudged, 1);
  assert.equal((await chase(env, DAY)).nudged, 0, 'не чаще раза в 2 часа');
  await age(env, 3.5);
  assert.equal((await chase(env, DAY)).escalated, 1);
  assert.match(to(sent, 4).at(-1).text, /не взял\(а\) задачу EG-0001/);
  assert.match(to(sent, 1).at(-1).text, /не взял\(а\) задачу/);
  assert.equal((await chase(env, DAY)).escalated, 0, 'эскалация один раз');
  assert.equal(workHours(Date.UTC(2026, 11, 7, 20, 0)), false); // 01:00 Ташкент
});

test('Просрочка: постановщику и руководителю один раз; на проверке >24 ч — напоминание постановщику', async () => {
  const { env, sent } = await setup();
  await create(env, sent);
  await handleUpdate(env, cb(RUSH, 't:1:take'));
  await env.DB.prepare('UPDATE tickets SET due_at=? WHERE id=1').bind(new Date(DAY - H).toISOString()).run();
  await chase(env, DAY); await chase(env, DAY);
  assert.equal(to(sent, 4).filter(s => /Просрочена/.test(s.text)).length, 1);
  await handleUpdate(env, msg(RUSH, 'По EG-0001 сделано: пост готов'));
  assert.match(to(sent, 2).at(-1).text, /просрочена[\s\S]*причину/, 'просрочено — без причины не сдать');
  assert.equal((await env.DB.prepare('SELECT status FROM tickets WHERE id=1').first()).status, 'in_progress');
  await handleUpdate(env, msg(RUSH, 'По EG-0001 причина: ждали согласование текста'));
  assert.match(to(sent, 1).at(-1).text, /Причина просрочки EG-0001[\s\S]*ждали согласование/);
  await handleUpdate(env, msg(RUSH, 'По EG-0001 сделано: пост готов'));
  assert.equal((await env.DB.prepare('SELECT status FROM tickets WHERE id=1').first()).status, 'review');
  await env.DB.prepare('UPDATE tickets SET updated_at=? WHERE id=1').bind(new Date(DAY - 25 * H).toISOString()).run();
  assert.equal((await chase(env, DAY)).review, 1);
  assert.match(to(sent, 1).at(-1).text, /ждёт вашей проверки/);
});

test('18.12: уведомление о сдаче понятное (что нужно, что сделано, срок, 2 таймера, кнопки); «Выполнена, закрыть» из комментария', async () => {
  const { env, sent } = await setup();
  await create(env, sent);
  await handleUpdate(env, cb(RUSH, 't:1:take'));
  await handleUpdate(env, msg(RUSH, 'По EG-0001 сделано: пост опубликован, ссылка t.me/x'));
  const n = to(sent, 1).at(-1);
  assert.match(n.text, /EG-0001 на проверке[\s\S]*Исполнитель: Рушана[\s\S]*Что нужно было:[\s\S]*Что сделано: пост опубликован, ссылка t\.me\/x[\s\S]*Срок:[\s\S]*⏱ С постановки:[\s\S]*⏱ С принятия:/);
  assert.deepEqual(n.reply_markup.inline_keyboard.flat().map(b => b.text), ['✔️ Принять и закрыть', '↩️ Вернуть на доработку']);
  // Вторая задача: исполнитель пишет комментарий, постановщик закрывает кнопкой.
  await handleUpdate(env, msg(BOSS, 'Поставь Рушане проверить станцию EnerGo 5 завтра'));
  await handleUpdate(env, cb(BOSS, 'c:' + token(to(sent, 1).at(-1))));
  await handleUpdate(env, cb(RUSH, 't:2:take'));
  await handleUpdate(env, msg(RUSH, 'По EG-0002 станция в норме, кабель на месте'));
  const note = to(sent, 1).at(-1);
  assert.ok(note.reply_markup.inline_keyboard.flat().some(b => b.callback_data === 't:2:close'), 'у постановщика есть «Выполнена, закрыть»');
  await handleUpdate(env, cb(BOSS, 't:2:close'));
  const t = await env.DB.prepare('SELECT * FROM tickets WHERE id=2').first();
  assert.equal(t.status, 'closed'); assert.ok(t.done_at);
  assert.match(to(sent, 2).at(-1).text, /Принято: EG-0002/);
});

test('18.12 скрин Анатолия: /tasks у постановщика, «Что по задаче eg 2», reply «Закрой эту задачу»', async () => {
  const { env, sent } = await setup();
  await create(env, sent);
  await handleUpdate(env, msg(BOSS, 'Поставь Рушане проверить станцию EnerGo 5 завтра'));
  await handleUpdate(env, cb(BOSS, 'c:' + token(to(sent, 1).at(-1))));
  await handleUpdate(env, cb(RUSH, 't:2:take'));
  await handleUpdate(env, msg(BOSS, '/tasks'));
  assert.match(to(sent, 1).at(-1).text, /Я поставил\(а\) \(2\):[\s\S]*EG-0001[\s\S]*EG-0002 · Проверить станцию[\s\S]*Рушана · В работе/);
  await handleUpdate(env, msg(BOSS, 'Что по задаче eg 2'));
  const show = to(sent, 1).at(-1);
  assert.match(show.text, /EG-0002[\s\S]*Статус: В работе[\s\S]*⏱ С постановки[\s\S]*История/);
  assert.doesNotMatch(show.text, /Записал/);
  await handleUpdate(env, { update_id: 99101, message: { message_id: 50, from: { id: 1, first_name: 'Виктор' }, chat: { id: 1, type: 'private' }, text: 'Закрой эту задачу', reply_to_message: { message_id: 49, text: 'Записал в EG-0002.' } } });
  assert.match(to(sent, 1).at(-1).text, /✔️ EG-0002 закрыта/);
  assert.equal((await env.DB.prepare('SELECT status FROM tickets WHERE id=2').first()).status, 'closed');
  assert.match(to(sent, 2).at(-1).text, /Принято: EG-0002/);
  // Исполнитель «закрой» — это сдача, а не закрытие.
  await handleUpdate(env, msg(RUSH, 'По EG-0001 сделано, закрой пожалуйста: пост опубликован'));
  assert.notEqual((await env.DB.prepare('SELECT status FROM tickets WHERE id=1').first()).status, 'closed');
});

test('18.12 перенаправление: кнопка у постановщика, список людей, новый исполнитель получает задачу, таймер «с принятия» заново', async () => {
  const { env, sent } = await setup();
  await create(env, sent);
  await handleUpdate(env, cb(RUSH, 't:1:take'));
  await handleUpdate(env, msg(BOSS, 'Что по EG-0001'));
  const card = to(sent, 1).at(-1);
  assert.ok(card.reply_markup.inline_keyboard.flat().some(b => b.callback_data === 'rd:1'), 'есть «Перенаправить»');
  await handleUpdate(env, cb(BOSS, 'rd:1'));
  const menu = to(sent, 1).at(-1);
  assert.match(menu.text, /Кому перенаправить EG-0001[\s\S]*Сейчас: Рушана[\s\S]*нажать Start/);
  const oz = menu.reply_markup.inline_keyboard.flat().find(b => /Озод/.test(b.text));
  await handleUpdate(env, cb(BOSS, oz.callback_data));
  const t = await env.DB.prepare('SELECT * FROM tickets WHERE id=1').first();
  assert.equal(t.assignee_id, 4); assert.equal(t.status, 'new'); assert.equal(t.accepted_at, null);
  assert.match(to(sent, 4).at(-1).text, /Вам перенаправлена задача от Виктор \(была у Рушана\)/);
  assert.match(to(sent, 2).at(-1).text, /перенаправлена: Озод[\s\S]*снята/);
  // Текстом: «Перенаправь EG-1 Рушане»; незнакомое имя — подсказка нажать Start.
  await handleUpdate(env, msg(BOSS, 'Перенаправь EG-0001 Камардину'));
  assert.match(to(sent, 1).at(-1).text, /не подключён|Кому перенаправить/);
  await handleUpdate(env, msg(BOSS, 'Перенаправь EG-0001 Рушане'));
  assert.equal((await env.DB.prepare('SELECT assignee_id FROM tickets WHERE id=1').first()).assignee_id, 2);
  await handleUpdate(env, msg(BOSS, 'Что по EG-0001'));
  assert.match(to(sent, 1).at(-1).text, /Перенаправлена: Рушана \(в работе[\s\S]*Перенаправлена: Озод \(не принимал/);
});
