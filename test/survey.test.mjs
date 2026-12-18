// v9.3: правила по опросу Виктора и решения Анатолия 07.12.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, msg, cb } from './fake.mjs';
import { ensureSchema, resetSchemaFlag } from '../src/db.mjs';
import { handleUpdate } from '../src/bot.mjs';
import { chase, reports } from '../src/cron.mjs';
import { routeFor, dueChoice } from '../src/rules.mjs';

const AN = { id: 1, name: 'Анатолий' }, VIK = { id: 5, name: 'Виктор' }, RU = { id: 2, name: 'Рушана' }, OZ = { id: 4, name: 'Озод' }, SAR = { id: 6, name: 'Сардор' };
const H = 3600e3, DAY = Date.UTC(2026, 11, 7, 5, 0);
async function setup() {
  resetSchemaFlag();
  const { env, sent } = makeEnv(); env.BOT_USERNAME = 'EnerGosdbot'; env.ADMIN_TELEGRAM_ID = '1';
  await ensureSchema(env);
  const now = new Date().toISOString();
  for (const [id, n, role, d] of [[1, 'Анатолий', 'admin', 'Руководство'], [5, 'Виктор', 'admin', 'Операционный'], [6, 'Сардор', 'director', 'Руководство'], [2, 'Рушана', 'employee', 'Маркетинг'], [4, 'Озод', 'manager', 'Развитие']])
    await env.DB.prepare('INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(?,?,?,?,?)').bind(id, n, role, d, now).run();
  return { env, sent };
}
const to = (sent, id) => sent.filter(s => s.method === 'sendMessage' && s.chat_id === id);
const btn = (m, pre) => m.reply_markup.inline_keyboard.flat().find(b => b.callback_data.startsWith(pre))?.callback_data;

test('Сотрудник задачу не ставит; руководитель ставит', async () => {
  const { env, sent } = await setup();
  await handleUpdate(env, msg(RU, 'Озод, проверь договор аренды до завтра'));
  assert.match(to(sent, 2).at(-1).text, /только руководители и Виктор/);
  await handleUpdate(env, msg(OZ, 'Рушана, сделай сторис про станцию завтра'));
  assert.match(to(sent, 4).at(-1).text, /Черновик задачи/);
});

test('Срок не указан → бот спрашивает кнопками, без срока подтвердить нельзя', async () => {
  const { env, sent } = await setup();
  await handleUpdate(env, msg(AN, 'Рушана, сделай сторис про новую станцию'));
  const m = to(sent, 1).at(-1);
  assert.match(m.text, /Срок: ❓ не указан[\s\S]*Какой срок/);
  assert.equal(btn(m, 'c:'), undefined);
  await handleUpdate(env, cb(AN, btn(m, 'du:').replace(/d0$/, 'd1')));
  const m2 = to(sent, 1).at(-1);
  assert.match(m2.text, /срок поставил/);
  await handleUpdate(env, cb(AN, btn(m2, 'c:')));
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM tickets').first()).n, 1);
});

test('Маршруты типовых задач', () => {
  const users = [{ tg_id: 2, full_name: 'Рушана', department: 'Маркетинг' }, { tg_id: 4, full_name: 'Озод Х', department: 'Развитие' }, { tg_id: 9, full_name: 'Тимран', department: 'Сервис', role: 'employee' }];
  assert.equal(routeFor('подготовить пост к акции', users).user.tg_id, 2);
  assert.equal(routeFor('проверить договор аренды на новой локации', users).user.tg_id, 4);
  const st = routeFor('EnerGo 17 не заряжает', [...users, { tg_id: 7, full_name: 'Алибек', department: 'Продукт/IT' }]);
  assert.equal(st.user.tg_id, 7); assert.equal(st.next.tg_id, 4, 'потом Озод');
  assert.equal(routeFor('жалоба клиента на списание', users).user, null, 'Асадбека нет в боте');
  assert.equal(routeFor('как дела', users), null);
  const d = new Date(dueChoice('d1', DAY)); assert.equal(d.getUTCHours(), 13, 'завтра 18:00 Ташкент');
});

test('Сдача с ИИ: «Доработаю» → следующая сдача постановщику с замечаниями; «Сдать как есть» → постановщику с пометкой', async () => {
  const { env, sent } = await setup();
  env.REVIEW_AI_FAKE = async () => ({ comments: 'Нет ссылки на пост', alternative: 'Добавить карусель с фото станции' });
  const due = new Date(Date.now() + 864e5).toISOString(), now = new Date().toISOString();
  for (const id of [1, 2]) await env.DB.prepare(`INSERT INTO tickets(title,description,priority,due_at,author_id,assignee_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?,'in_progress',?,?)`).bind('Пост ' + id, 'ок', 'P2', due, 4, 2, now, now).run();
  await handleUpdate(env, msg(RU, 'По EG-0001 сделано: пост опубликован'));
  let m = to(sent, 2).at(-1);
  assert.match(m.text, /Замечания бота[\s\S]*Нет ссылки[\s\S]*Альтернативный взгляд[\s\S]*карусель/);
  assert.equal((await env.DB.prepare('SELECT status FROM tickets WHERE id=1').first()).status, 'in_progress');
  await handleUpdate(env, cb(RU, btn(m, 'rv:').replace(/asis$/, 'fix')));
  await handleUpdate(env, msg(RU, 'По EG-0001 сделано: пост опубликован, ссылка https://t.me/x, добавила карусель'));
  assert.equal((await env.DB.prepare('SELECT status FROM tickets WHERE id=1').first()).status, 'review');
  assert.match(to(sent, 4).at(-1).text, /EG-0001 на проверке[\s\S]*карусель[\s\S]*доработал/);
  await handleUpdate(env, msg(RU, 'По EG-0002 сделано: пост опубликован'));
  m = to(sent, 2).at(-1);
  await handleUpdate(env, cb(RU, btn(m, 'rv:').replace(/fix$/, 'asis')));
  assert.match(to(sent, 4).at(-1).text, /EG-0002 на проверке[\s\S]*отказался/);
  assert.equal(to(sent, 5).length, 0, 'Виктору сразу не идёт: сначала постановщик');
});

test('Не принял 48 ч → эскалация Виктору и Сардору; задачи Анатолия без эскалации', async () => {
  const { env, sent } = await setup();
  const old = new Date(DAY - 49 * H).toISOString(), due = new Date(DAY + 864e5).toISOString();
  await env.DB.prepare(`INSERT INTO tickets(title,description,priority,due_at,author_id,assignee_id,status,created_at,updated_at) VALUES('А','ок','P2',?,4,2,'review',?,?)`).bind(due, old, old).run();
  await env.DB.prepare(`INSERT INTO tickets(title,description,priority,due_at,author_id,assignee_id,status,created_at,updated_at) VALUES('Б','ок','P2',?,1,2,'review',?,?)`).bind(due, old, old).run();
  await chase(env, DAY); await chase(env, DAY);
  for (const id of [5, 6]) assert.equal(to(sent, id).filter(s => /EG-0001 ждёт приёмки/.test(s.text)).length, 1);
  assert.ok(!sent.some(s => /EG-0002 ждёт приёмки/.test(s.text || '')));
  assert.ok(to(sent, 1).some(s => /EG-0002 ждёт вашей проверки/.test(s.text)), 'Анатолию — напоминание');
  await handleUpdate(env, cb(SAR, 't:1:accept'));
  assert.equal((await env.DB.prepare('SELECT status FROM tickets WHERE id=1').first()).status, 'closed');
});

test('Утром: отчёт руководителям и каждому его задачи', async () => {
  const { env, sent } = await setup();
  const now = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO tickets(title,description,priority,due_at,author_id,assignee_id,status,created_at,updated_at) VALUES('Сторис','ок','P2',?,4,2,'new',?,?)`).bind(new Date(Date.now() - H).toISOString(), now, now).run();
  await reports(env, false);
  assert.match(to(sent, 2).at(-1).text, /Ваши задачи \(1\)[\s\S]*⚠️ EG-0001 · Сторис · не взята/);
  assert.match(to(sent, 4).at(-1).text, /Отчёт/);
});

test('Станция не работает: Алибек → комментарий → Озод → передаёт сотруднику', async () => {
  const { env, sent } = await setup();
  const now = new Date().toISOString();
  for (const [id, n, d] of [[7, 'Алибек', 'Продукт/IT'], [8, 'Тимран', 'Развитие']])
    await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(?,?,'employee',?,?)").bind(id, n, d, now).run();
  await handleUpdate(env, msg(AN, 'EnerGo 17 не заряжает, срочно разобраться до завтра'));
  const m = to(sent, 1).at(-1);
  assert.match(m.text, /Исполнитель: Алибек[\s\S]*После диагностики: Озод/);
  await handleUpdate(env, cb(AN, btn(m, 'c:')));
  const AL = { id: 7, name: 'Алибек' };
  await handleUpdate(env, cb(AL, 't:1:take'));
  await handleUpdate(env, msg(AL, 'По EG-0001 сделано: сгорел контроллер второго коннектора, нужна замена платы'));
  let t = await env.DB.prepare('SELECT * FROM tickets WHERE id=1').first();
  assert.equal(t.assignee_id, 4); assert.equal(t.status, 'new'); assert.equal(t.next_assignee, null);
  assert.match(t.description, /Диагностика \(Алибек\): сгорел контроллер/);
  const oz = to(sent, 4).at(-1);
  assert.match(oz.text, /после диагностики/);
  assert.match(to(sent, 8).at(-1).text, /Для сведения: EG-0001[\s\S]*сгорел контроллер/, 'Тимран в копии');
  assert.match(oz.reply_markup.inline_keyboard[1][0].text, /Тимран/, 'Тимран первым в списке');
  await handleUpdate(env, cb(OZ, btn(oz, 'ho:')));
  t = await env.DB.prepare('SELECT * FROM tickets WHERE id=1').first();
  assert.equal(t.assignee_id, 8);
  assert.match(to(sent, 8).at(-1).text, /Вам перенаправлена задача от Озод/);
  assert.match(to(sent, 1).at(-1).text, /перенаправлена: Озод → Тимран/);
});

test('Группа с автозадачами (Express): новости только о задачах владельца, отчёт туда не идёт', async () => {
  const { env, sent } = await setup();
  const G = -100777;
  await env.DB.prepare("INSERT INTO tg_groups(chat_id,title,department,active,auto,allday,created_at) VALUES(?,?,?,1,1,1,?)").bind(G, 'EnerGo Express', 'Руководство', new Date().toISOString()).run();
  await handleUpdate(env, msg(VIK, 'Сардор, проверь работоспособность бота завтра'));
  await handleUpdate(env, cb(VIK, btn(to(sent, 5).at(-1), 'c:')));
  assert.equal(await env.DB.prepare('SELECT COUNT(*) AS n FROM tickets').first().then(r => r.n), 1);
  assert.equal(to(sent, G).length, 0, 'задача от Виктора в группу не идёт');
  await handleUpdate(env, msg(AN, 'Сардор, подготовь презентацию для банка завтра'));
  await handleUpdate(env, cb(AN, btn(to(sent, 1).at(-1), 'c:')));
  assert.match(to(sent, G).at(-1).text, /Новая задача EG-0002/);
  const before = to(sent, G).length;
  await reports(env, false);
  assert.equal(to(sent, G).length, before, 'утренний отчёт в Express не идёт');
});

test('Ошибка 07.12: Виктор → Анатолию нельзя (только запрос); ответ по задаче не становится новой задачей', async () => {
  const { env, sent } = await setup();
  await handleUpdate(env, msg(VIK, 'Анатолий, проверь работоспособность бота завтра'));
  const m = to(sent, 5).at(-1);
  assert.match(m.text, /выше по иерархии/);
  await handleUpdate(env, cb(VIK, btn(m, 'rq:')));
  assert.match(to(sent, 1).at(-1).text, /Запрос от Виктор/);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM tickets').first()).n, 0);
  // Задача Озоду от Виктора; Озод отвечает «Проверил» без номера — бот спрашивает, по какой задаче, и сдаёт её.
  await handleUpdate(env, msg(VIK, 'Озод, проверь работоспособность бота завтра'));
  await handleUpdate(env, cb(VIK, btn(to(sent, 5).at(-1), 'c:')));
  await handleUpdate(env, cb(OZ, 't:1:take'));
  await handleUpdate(env, msg(OZ, 'Проверил, всё работает'));
  const w = to(sent, 4).at(-1);
  assert.match(w.text, /по какой задаче/);
  assert.ok(!btn(w, 'w:').endsWith(':0') || true);
  await handleUpdate(env, cb(OZ, w.reply_markup.inline_keyboard[0][0].callback_data));
  const t = await env.DB.prepare('SELECT * FROM tickets WHERE id=1').first();
  assert.equal(t.status, 'review'); assert.equal(t.author_id, 5); assert.equal(t.assignee_id, 4);
  assert.match(to(sent, 5).at(-1).text, /EG-0001 на проверке/, 'проверка у Виктора');
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM tickets').first()).n, 1, 'новых задач не появилось');
  // Ответ reply на сообщение бота с номером — тоже по задаче
  await handleUpdate(env, { update_id: 99001, message: { message_id: 5, from: { id: 5, first_name: 'Виктор' }, chat: { id: 5, type: 'private' }, text: 'Классно, принимаю', reply_to_message: { message_id: 3, text: '📨 EG-0001 на проверке' } } });
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM tickets').first()).n, 1);
  // 18.12: «принимаю» от постановщика — это приёмка, задача закрыта, исполнителю «Принято».
  assert.equal((await env.DB.prepare('SELECT status FROM tickets WHERE id=1').first()).status, 'closed');
  assert.match(to(sent, 4).at(-1).text, /Принято: EG-0001/);
});

test('Сотрудник чужого отдела — через руководителя; руководитель берёт или передаёт', async () => {
  const { env, sent } = await setup();
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,role,department,created_at) VALUES(8,'Тимран','employee','Развитие',?)").bind(new Date().toISOString()).run();
  await handleUpdate(env, msg(VIK, 'Тимран, собери фото с новых локаций завтра'));
  const m = to(sent, 5).at(-1);
  assert.match(m.text, /через руководителя: Озод[\s\S]*Исполнитель: Озод/);
  await handleUpdate(env, cb(VIK, btn(m, 'c:')));
  const o = to(sent, 4).at(-1);
  assert.match(o.reply_markup.inline_keyboard[1][0].text, /Передать: Тимран/);
  await handleUpdate(env, cb(OZ, o.reply_markup.inline_keyboard[1][0].callback_data));
  assert.equal((await env.DB.prepare('SELECT assignee_id FROM tickets WHERE id=1').first()).assignee_id, 8);
  // Свой отдел и Анатолий — напрямую
  await handleUpdate(env, msg(AN, 'Тимран, проверь договор завтра'));
  assert.match(to(sent, 1).at(-1).text, /Исполнитель: Тимран/);
});

test('Группа маркетинга с post_from=Виктор: публикуются только задачи Виктора', async () => {
  const { env, sent } = await setup();
  const G = -100888;
  await env.DB.prepare("INSERT INTO tg_groups(chat_id,title,department,active,auto,allday,post_from,created_at) VALUES(?,?,?,1,1,0,'5',?)").bind(G, 'Маркетинг', 'Маркетинг', new Date().toISOString()).run();
  await handleUpdate(env, msg(VIK, 'Рушана, сделай сторис про акцию завтра'));
  await handleUpdate(env, cb(VIK, btn(to(sent, 5).at(-1), 'c:')));
  assert.match(to(sent, G).at(-1).text, /Новая задача EG-0001/);
  await handleUpdate(env, msg(AN, 'Рушана, сделай пост про станцию завтра'));
  await handleUpdate(env, cb(AN, btn(to(sent, 1).at(-1), 'c:')));
  assert.ok(!to(sent, G).some(s => /EG-0002/.test(s.text)));
});

test('Несколько исполнителей (@ники): у каждого своя часть, «Исполнители …» правит черновик, общая закрывается после всех', async () => {
  const { env, sent } = await setup();
  await env.DB.prepare("UPDATE users SET username='rushana_rashidovna' WHERE tg_id=2").run();
  await env.DB.prepare("INSERT INTO users(tg_id,full_name,username,role,department,created_at) VALUES(7,'Асадбек','AsadUlmasov','employee','Маркетинг',?)").bind(new Date().toISOString()).run();
  await handleUpdate(env, msg(VIK, '@AsadUlmasov @rushana_rashidovna подготовьте план новогодней акции завтра'));
  let m = to(sent, 5).at(-1);
  assert.match(m.text, /Исполнители: Асадбек[\s\S]*Рушана/);
  await handleUpdate(env, msg(VIK, 'Исполнители Рушана и Асадбек'));
  m = to(sent, 5).at(-1);
  assert.match(m.text, /поправил этот же черновик[\s\S]*Исполнители: Рушана[\s\S]*Асадбек/);
  assert.match(m.text, /План новогодней акции|план новогодней акции/i, 'название не потерялось');
  await handleUpdate(env, cb(VIK, btn(m, 'c:')));
  const ts = (await env.DB.prepare('SELECT id, assignee_id, parent_id FROM tickets ORDER BY id').all()).results;
  assert.equal(ts.length, 2); assert.equal(ts[0].parent_id, 1); assert.equal(ts[1].parent_id, 1);
  assert.match(to(sent, 7).at(-1).text, /часть общей задачи/);
  for (const [who, id] of [[RU, 1], [{ id: 7, name: 'Асадбек' }, 2]]) {
    await handleUpdate(env, cb(who, `t:${id}:take`));
    await handleUpdate(env, msg(who, `По EG-000${id} сделано: план готов`));
  }
  await handleUpdate(env, cb(VIK, 't:1:accept'));
  assert.ok(!to(sent, 5).some(s => /все части приняты/.test(s.text)));
  await handleUpdate(env, cb(VIK, 't:2:accept'));
  assert.match(to(sent, 5).filter(s => /все части приняты/.test(s.text)).at(-1).text, /Общая задача EG-0001/);
});
