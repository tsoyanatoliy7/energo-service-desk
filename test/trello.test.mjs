// Trello → личные сообщения тем, кого тегнули (Анатолий 14.12.2026).
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './fake.mjs';
import { ensureSchema, resetSchemaFlag } from '../src/db.mjs';
import { trelloSweep, trelloMorning, mentionsOf, pingText } from '../src/trello.mjs';

const card = (id, name) => ({ id, name, url: `https://trello.com/c/${id}` });
const by = (username, name) => ({ username, name });
const T = Date.parse('2026-12-14T07:00:00Z'); // 12:00 Ташкент
const at = h => new Date(T + h * 3600e3).toISOString();

async function setup() {
  resetSchemaFlag();
  const { env } = makeEnv(); await ensureSchema(env);
  const kv = new Map(); env.SITE_DATA = { get: async (k, t) => { const v = kv.get(k); return v == null ? null : t === 'json' ? JSON.parse(v) : v; }, put: async (k, v) => kv.set(k, v) };
  for (const [id, n] of [[465302552, 'Анатолий'], [6928486981, 'Виктор'], [785373094, 'Озод'], [555, 'Тимран Кутлуков']])
    await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(?,?,'employee','Общее','x')").bind(id, n).run();
  const out = []; const send = async (e, chat, text, markup) => { out.push({ chat, text, markup }); return { ok: true }; };
  const feed = acts => kv.set('trello:acts', JSON.stringify({ at: 'x', acts }));
  return { env, out, send, feed };
}
const hours = () => true;

test('Trello: упоминания по @username, Kazakstan Advising = Виктор', () => {
  assert.deepEqual(mentionsOf('Прошу согласовать @anatoliytsoy1 @KazakstanAdvising @nobody'), ['anatoliytsoy1', 'kazakstanadvising']);
});

test('Trello: первый запуск — одна сводка на человека, потом личные сообщения, ответ закрывает, «Согласовано» — тому, кто просил', async () => {
  const { env, out, send, feed } = await setup();
  feed([
    { id: 'a1', type: 'commentCard', date: at(-48), card: card('c1', 'Ресторан Янгиюль'), list: 'Согласование', by: by('user77346307', 'Озодбек'), text: '@kazakstanadvising @anatoliytsoy1 посмотрите' },
    { id: 'a2', type: 'commentCard', date: at(-47), card: card('c1', 'Ресторан Янгиюль'), by: by('anatoliytsoy1', 'Anatoliy Tsoy'), text: 'Смотрю' },
  ]);
  let r = await trelloSweep(env, { send, workHours: hours }, T);
  assert.equal(r.digests, 1); // только Виктор: Анатолий уже ответил
  assert.equal(out[0].chat, 6928486981); assert.match(out[0].text, /Ресторан Янгиюль/); assert.match(out[0].text, /Озод упомянул\(а\) вас/);
  out.length = 0;
  feed([
    { id: 'a3', type: 'commentCard', date: at(1), card: card('c2', 'Сырдарья Аукцион'), list: 'Согласование', by: by('user24527213', 'Тимран Кутлуков'), text: 'Прошу согласовать @anatoliytsoy1' },
    { id: 'a4', type: 'addMemberToCard', date: at(1), card: card('c3', 'Ташкент Сити'), by: by('user77346307', 'Озодбек'), member: by('victormamedov', 'VICTOR MAMEDOV') },
  ]);
  r = await trelloSweep(env, { send, workHours: hours }, T + 2 * 3600e3);
  assert.equal(r.sent, 2);
  const a = out.find(o => o.chat === 465302552);
  assert.match(a.text, /Тимран просит вас согласовать карточку «Сырдарья Аукцион» \(список «Согласование»\)/);
  assert.match(a.text, /@Анатолий/); assert.equal(a.markup.inline_keyboard[0][0].url, 'https://trello.com/c/c2');
  assert.match(out.find(o => o.chat === 6928486981).text, /добавил\(а\) вас в карточку «Ташкент Сити»/);
  // Повторный прогон ничего не дублирует.
  out.length = 0; await trelloSweep(env, { send, workHours: hours }, T + 3 * 3600e3); assert.equal(out.length, 0);
  // Через сутки без ответа — одно напоминание.
  await trelloSweep(env, { send, workHours: hours }, T + 26 * 3600e3);
  assert.equal(out.filter(o => /Напоминание/.test(o.text)).length, 2); // Анатолию (Сырдарья) и Виктору (Янгиюль)
  out.length = 0; await trelloSweep(env, { send, workHours: hours }, T + 27 * 3600e3); assert.equal(out.length, 0);
  // Утром — список открытого.
  await trelloMorning(env, send, T + 27 * 3600e3);
  assert.equal(out.length, 2);
  // Анатолий согласовал — Тимрану сообщение, напоминаний больше нет.
  out.length = 0;
  feed([{ id: 'a5', type: 'commentCard', date: at(28), card: card('c2', 'Сырдарья Аукцион'), by: by('anatoliytsoy1', 'Anatoliy Tsoy'), text: 'Согласовано' }]);
  await trelloSweep(env, { send, workHours: hours }, T + 29 * 3600e3);
  assert.equal(out.length, 1); assert.equal(out[0].chat, 555); assert.match(out[0].text, /Анатолий согласовал\(а\) «Сырдарья Аукцион»/);
  out.length = 0; await trelloMorning(env, send, T + 30 * 3600e3);
  assert.deepEqual(out.map(o => o.chat), [6928486981]);
});

test('Trello: свои упоминания и «не согласовано» не путаются', async () => {
  const { env, out, send, feed } = await setup();
  feed([]); await trelloSweep(env, { send, workHours: hours }, T); // курсор
  feed([
    { id: 'b1', type: 'commentCard', date: at(1), card: card('c9', 'X'), by: by('anatoliytsoy1', 'A'), text: '@anatoliytsoy1 себе' },
    { id: 'b2', type: 'commentCard', date: at(1), card: card('c9', 'X'), by: by('anatoliytsoy1', 'A'), text: 'Не согласовано, @victormamedov посмотри' },
  ]);
  await trelloSweep(env, { send, workHours: hours }, T + 2 * 3600e3);
  assert.equal(out.length, 1); assert.equal(out[0].chat, 6928486981); assert.match(out[0].text, /просит вас согласовать/);
  assert.equal(pingText({ kind: 'mention', from_name: 'A', card_name: '<b>', text: '' }).includes('&lt;b&gt;'), true);
});

test('Trello: «Согласовано» Анатолия закрывает просьбы к остальным по карточке', async () => {
  const { env, out, send, feed } = await setup();
  feed([]); await trelloSweep(env, { send, workHours: hours }, T);
  feed([{ id: 'd1', type: 'commentCard', date: at(1), card: card('c5', 'Асака банк'), by: by('user24527213', 'Тимран'), text: 'Прошу согласовать @anatoliytsoy1 @victormamedov' },
    { id: 'd2', type: 'commentCard', date: at(2), card: card('c5', 'Асака банк'), by: by('anatoliytsoy1', 'A'), text: 'Согласовано' }]);
  await trelloSweep(env, { send, workHours: hours }, T + 3 * 3600e3);
  assert.equal(out.filter(o => o.chat === 6928486981).length, 0); // Виктору уже не нужно
  assert.equal(out.filter(o => o.chat === 555).length, 1);
});
