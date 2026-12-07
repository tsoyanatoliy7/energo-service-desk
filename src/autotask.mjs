// Задачи из переписки группы без упоминания бота (решение Анатолия 07.12.2026, группа «EnerGo Express»).
// Бот видит все сообщения (бот — админ группы или Privacy Mode выключен), хранит последние сообщения 24 часа
// только для контекста, сам решает, где задача: быстрый фильтр → ИИ (с контекстом) → карточка в группе.
//   Уверенно и пишет руководитель → задача создаётся сразу, в группе «✅ Записал … [Отменить] [Не тот исполнитель]».
//   Не уверен → «📝 Похоже на задачу … [Создать] [Не задача]», нажать может автор сообщения или админ.
//   Болтовня, вопросы, ответы «ок» — молчит.
import { iso, ticketNo, getUser, activeUsers, createTicket, getTicket, applyAction } from './db.mjs';
import { findPeople, parseDue, parsePriority, makeTitle, findStation } from './nlu.mjs';
import { rosterMatch } from './team.mjs';
import { dirPerson, deskRole } from './teamdir.mjs';
import { BOSS, DUE_CHOICES, dueChoice, routeFor, canAssign, viaHead } from './rules.mjs';

export const AUTO_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS group_msgs (chat_id INTEGER NOT NULL, msg_id INTEGER NOT NULL, from_id INTEGER, from_name TEXT, text TEXT, reply_to INTEGER, created_at TEXT NOT NULL, PRIMARY KEY (chat_id, msg_id))`,
  `CREATE TABLE IF NOT EXISTS group_drafts (token TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, msg_id INTEGER, author_id INTEGER NOT NULL, ticket_id INTEGER, payload TEXT NOT NULL, created_at TEXT NOT NULL)`,
];
export const AUTO_MIGRATIONS = [
  'ALTER TABLE tg_groups ADD COLUMN auto INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE tg_groups ADD COLUMN allday INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE tickets ADD COLUMN group_id INTEGER',
  'ALTER TABLE tickets ADD COLUMN next_assignee INTEGER',
  'ALTER TABLE group_msgs ADD COLUMN checked INTEGER NOT NULL DEFAULT 0', // разобрано ИИ (сверка раз в 5 минут добирает пропущенное)
  'ALTER TABLE group_msgs ADD COLUMN tries INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE group_msgs ADD COLUMN reply_from INTEGER',
  'ALTER TABLE tickets ADD COLUMN parent_id INTEGER', // общая задача с несколькими исполнителями: части ссылаются на первую
  'ALTER TABLE tg_groups ADD COLUMN post_from TEXT', // чьи задачи публиковать в группе (tg id через запятую): Express — Анатолий, маркетинг — Виктор // после диагностики задача переходит к нему (станции: Алибек → Озод)
];
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const tok = () => [...crypto.getRandomValues(new Uint8Array(6))].map(b => b.toString(16).padStart(2, '0')).join('');

// Быстрый фильтр: без него ИИ не вызываем. Нужны адресат (имя, @ник или ответ человеку) и признак поручения.
const CUE = /(сдела|подготов|провер|пришл|отправ|позвон|напиш|узна|соглас|исправ|почин|замени|закаж|купи|оплат|выясни|разбер|посмотр|запуст|подключ|настро|обнов|собер|дай|скинь|нужно|надо|необходимо|срочно|до\s+(завтра|сегодня|\d)|к\s+(завтра|вечеру|утру|\d)|сегодня|завтра|дедлайн|срок|qil|tayyorla|yubor|tekshir|kerak)/i;
const CHATTER = /^(ок|ok|окей|да|нет|спасибо|понял|принял|хорошо|👍|\+|ага|ясно|договорились|ладно)[.!)\s]*$/i;
export function looksLikeTask(text, { people = [], replyToPerson = false, atUser = false } = {}) {
  const t = String(text || '').trim();
  if (t.length < 8 || CHATTER.test(t)) return false;
  if (!people.length && !replyToPerson && !atUser) return false;
  return CUE.test(t);
}

/** Спрашиваем ИИ с контекстом. Возвращает {task, confidence, assignee, title, due, priority} или null. */
export async function classify(env, { text, author, context, names }) {
  if (env.TASK_AI_FAKE) return env.TASK_AI_FAKE({ text, author, context, names });
  if (!env.AI) return null;
  const sys = `Ты помощник руководителя EnerGo (сеть зарядных станций). По сообщению в рабочем чате реши, ставит ли автор задачу конкретному человеку.
Задача — поручение что-то сделать (с результатом), обычно с именем исполнителя. НЕ задача: болтовня, мнение, вопрос «как дела», ответ «ок», обсуждение без поручения, отчёт «сделал».
Люди в команде: ${names.join(', ')}.
Ответь только JSON: {"task":true|false,"confidence":0..1,"assignee":"имя из списка или пусто","title":"суть задачи, до 12 слов, без имени и срока","due":"срок словами как в тексте или пусто","priority":"P1|P2|P3"}`;
  const ctx = context.map(m => `${m.from_name}: ${m.text}`).join('\n').slice(-2500);
  try {
    const r = await Promise.race([
      env.AI.run(env.TASK_AI_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast', { temperature: 0, max_tokens: 200, messages: [
        { role: 'system', content: sys },
        { role: 'user', content: `Предыдущие сообщения:\n${ctx || '—'}\n\nНовое сообщение от ${author}:\n${text}` }] }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 15000))]);
    const raw = typeof r?.response === 'string' ? r.response : JSON.stringify(r?.response || '');
    const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    return { task: !!j.task, confidence: Math.max(0, Math.min(1, +j.confidence || 0)), assignee: String(j.assignee || ''), title: String(j.title || '').slice(0, 200), due: String(j.due || ''), priority: ['P1', 'P2', 'P3'].includes(j.priority) ? j.priority : 'P2' };
  } catch { return null; }
}

// Участник группы, которого ещё нет в боте: заводим сотрудником (отдел по оргструктуре), чтобы ему можно было ставить задачи.
export async function ensureMember(env, from) {
  if (!from || from.is_bot) return null;
  let u = await getUser(env, from.id);
  if (u) return u;
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || String(from.id);
  const r = deskRole(await dirPerson(env, from.id)) || rosterMatch(name, from.username) || { role: 'employee', department: 'Общее' };
  const role = r.role === 'admin' && !(await dirPerson(env, from.id))?.desk_admin ? 'employee' : r.role;
  await env.DB.prepare('INSERT OR IGNORE INTO users(tg_id,full_name,username,role,department,created_at) VALUES(?,?,?,?,?,?)')
    .bind(from.id, name.slice(0, 80), from.username || null, role, r.department, iso()).run();
  return getUser(env, from.id);
}

// Срок не указан → спрашиваем кнопками (опрос Виктора). Задача уже записана со сроком по умолчанию, кнопка его меняет.
const dueRows = token => [DUE_CHOICES.slice(0, 2).map(([c, l]) => ({ text: '🕒 ' + l, callback_data: `g:${token}:du:${c}` })), DUE_CHOICES.slice(2).map(([c, l]) => ({ text: '🕒 ' + l, callback_data: `g:${token}:du:${c}` }))];
const draftLine = (d, a) => `${esc(a?.full_name || '❓ исполнитель не понятен')}${d.extra_ids?.length ? ` и ещё ${d.extra_ids.length} (у каждого своя часть)` : ''} · ${esc(d.title)}\nСрок: ${d.dueText}${d.priority !== 'P2' ? ' · ' + d.priority : ''}`;

// Несколько исполнителей в одном поручении (@Асадбек и @Рушана): у каждого своя часть, та же иерархия.
async function extras(env, author, main, people, users) {
  const out = [];
  for (const h of people) {
    let x = h.user;
    if (!main || x.tg_id === main.tg_id || x.tg_id === author.tg_id) continue;
    const head = await viaHead(env, author, x, users); if (head) x = head;
    if (!(await canAssign(env, author, x)) || x.tg_id === main.tg_id || out.includes(x.tg_id)) continue;
    out.push(x.tg_id);
  }
  return out;
}

/** Записать задачу и показать карточку в группе (срок не указан — кнопки срока). Используется и поручением 'task'. */
export async function recordTask(env, chatId, msgId, d, assignee, { send, notifyAssignee }, token = tok()) {
  const id = await createTicket(env, { ...d, group_id: chatId });
  await env.DB.prepare('UPDATE tickets SET group_id=? WHERE id=?').bind(chatId, id).run();
  const parts = [];
  for (const x of d.extra_ids || []) {
    const pid = await createTicket(env, { ...d, assignee_id: x });
    await env.DB.prepare('UPDATE tickets SET group_id=?, parent_id=? WHERE id=?').bind(chatId, id, pid).run();
    parts.push(pid);
  }
  if (parts.length) await env.DB.prepare('UPDATE tickets SET parent_id=? WHERE id=?').bind(id, id).run();
  await env.DB.prepare('INSERT INTO group_drafts(token,chat_id,msg_id,author_id,ticket_id,payload,created_at) VALUES(?,?,?,?,?,?,?)').bind(token, chatId, msgId || null, d.author_id, id, JSON.stringify(d), iso()).run();
  const t = await getTicket(env, id);
  await send(env, chatId, `✅ Записал ${ticketNo(id)}: ${draftLine(d, assignee)}${d.due_explicit ? '' : '\nСрок не указан, выберите:'}`,
    { inline_keyboard: [...(d.due_explicit ? [] : dueRows(token)), [{ text: '↩️ Отменить', callback_data: `g:${token}:undo` }, { text: '👤 Другой исполнитель', callback_data: `g:${token}:who` }]] },
    { extra: msgId ? { reply_parameters: { message_id: msgId, allow_sending_without_reply: true } } : {} });
  await notifyAssignee(env, t, d.author_id);
  for (const pid of parts) await notifyAssignee(env, await getTicket(env, pid), d.author_id, `🆕 Вам часть общей задачи ${ticketNo(id)}`);
  return id;
}

/** Сообщение группы в режиме auto. Возвращает true, если бот что-то сделал. */
export async function onAutoMessage(env, g, msg, { send, tg, notifyAssignee, groupNotice, fmt, submit }) {
  const text = String(msg.text || msg.caption || '').trim();
  const author = await ensureMember(env, msg.from);
  if (!text || !author) return false;
  const replyFrom = msg.reply_to_message?.from;
  if (replyFrom && !replyFrom.is_bot) await ensureMember(env, replyFrom);
  await env.DB.prepare('INSERT OR REPLACE INTO group_msgs(chat_id,msg_id,from_id,from_name,text,reply_to,reply_from,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .bind(msg.chat.id, msg.message_id, author.tg_id, author.full_name, text.slice(0, 1500), msg.reply_to_message?.message_id || null, replyFrom && !replyFrom.is_bot ? replyFrom.id : null, iso()).run();
  await env.DB.prepare('DELETE FROM group_msgs WHERE created_at < ?').bind(iso(Date.now() - 864e5)).run();
  // «Готово» исполнителя в ответ на карточку задачи → на проверку.
  if (await doneFromReply(env, msg, author, text, { send, submit })) { await markChecked(env, msg.chat.id, msg.message_id); return true; }
  return analyzeMsg(env, { chat_id: msg.chat.id, msg_id: msg.message_id, text, reply_from: replyFrom && !replyFrom.is_bot ? replyFrom.id : null }, author, { send, notifyAssignee, fmt });
}

const markChecked = (env, chat, id) => env.DB.prepare('UPDATE group_msgs SET checked=1 WHERE chat_id=? AND msg_id=?').bind(chat, id).run();

/** Разбор одного сообщения группы: задача или нет. Сразу при получении и повторно при сверке раз в 5 минут. */
export async function analyzeMsg(env, m, author, { send, notifyAssignee, fmt }) {
  const done = () => markChecked(env, m.chat_id, m.msg_id).then(() => false);
  // Без дублей: по этому сообщению уже есть карточка или задача.
  if (await env.DB.prepare('SELECT 1 FROM group_drafts WHERE chat_id=? AND msg_id=?').bind(m.chat_id, m.msg_id).first()) return done();
  const text = m.text;
  // Ставят задачи только руководители (опрос Виктора 07.12) — сообщения остальных не разбираем.
  if (!BOSS.includes(author.role)) return done();
  const users = (await activeUsers(env)).filter(u => u.tg_id !== author.tg_id);
  const people = findPeople(text, users);
  const replyPerson = m.reply_from && m.reply_from !== author.tg_id ? await getUser(env, m.reply_from) : null;
  if (!looksLikeTask(text, { people, replyToPerson: !!replyPerson, atUser: /@\w{4,}/.test(text) })) return done();
  const context = ((await env.DB.prepare('SELECT from_name, text FROM group_msgs WHERE chat_id=? AND msg_id<? ORDER BY msg_id DESC LIMIT 8').bind(m.chat_id, m.msg_id).all()).results || []).reverse();
  const ai = await classify(env, { text, author: author.full_name, context, names: users.map(u => u.full_name) });
  if (!ai) { await env.DB.prepare('UPDATE group_msgs SET tries=tries+1 WHERE chat_id=? AND msg_id=?').bind(m.chat_id, m.msg_id).run(); return false; } // ИИ не ответил — повторит сверка
  if (!ai.task || ai.confidence < 0.5) return done();
  const rt = routeFor(text, users);
  let assignee = (ai.assignee && findPeople(ai.assignee, users)[0]?.user) || people[0]?.user || replyPerson || rt?.user || null;
  if (assignee && !(await canAssign(env, author, assignee))) return done(); // вышестоящему задачи не ставим (иерархия)
  // Сотруднику чужого отдела — через руководителя (он примет или передаст).
  let hint = '';
  const head = assignee && await viaHead(env, author, assignee, users);
  if (head) { hint = `\nПредложено передать: ${assignee.full_name}`; assignee = head; }
  const due = parseDue(ai.due ? ai.due + ' ' + text : text);
  const d = { title: ai.title || makeTitle(text, people), description: 'Уточнит исполнитель: что считать готовым' + hint, priority: parsePriority(text) !== 'P2' ? parsePriority(text) : ai.priority,
    due_at: due.due, due_explicit: due.explicit, dueText: due.explicit ? fmt(due.due) : '❓ не указан', author_id: author.tg_id, assignee_id: assignee?.tg_id || null, extra_ids: await extras(env, author, assignee, people, users), next_assignee: rt?.next && assignee?.tg_id === rt.user?.tg_id ? rt.next.tg_id : null, source_text: text, source_lang: 'ru', station: findStation(text) };
  await markChecked(env, m.chat_id, m.msg_id);
  const token = tok();
  const sure = ai.confidence >= 0.75 && assignee && BOSS.includes(author.role);
  if (sure) { await recordTask(env, m.chat_id, m.msg_id, d, assignee, { send, notifyAssignee }, token); return true; }
  await env.DB.prepare('INSERT INTO group_drafts(token,chat_id,msg_id,author_id,payload,created_at) VALUES(?,?,?,?,?,?)').bind(token, m.chat_id, m.msg_id, author.tg_id, JSON.stringify(d), iso()).run();
  await send(env, m.chat_id, `📝 Похоже на задачу: ${draftLine(d, assignee)}`,
    { inline_keyboard: [...(d.due_explicit ? [] : dueRows(token)), [{ text: '✅ Создать', callback_data: `g:${token}:ok` }, { text: '👤 Исполнитель', callback_data: `g:${token}:who` }, { text: '✖ Не задача', callback_data: `g:${token}:no` }]] },
    { extra: { disable_notification: true, reply_parameters: { message_id: m.msg_id, allow_sending_without_reply: true } } });
  return true;
}

/** Сверка раз в 5 минут (Анатолий 07.12): добрать сообщения, которые не разобрали сразу (ИИ не ответил, сбой). */
export async function sweepGroups(env, deps, now = Date.now()) {
  const rows = (await env.DB.prepare('SELECT * FROM group_msgs WHERE checked=0 AND tries<3 AND created_at<? ORDER BY created_at LIMIT 10').bind(iso(now - 60e3)).all().catch(() => null))?.results || [];
  let made = 0;
  for (const r of rows) {
    const author = await getUser(env, r.from_id);
    if (!author) { await markChecked(env, r.chat_id, r.msg_id); continue; }
    if (await analyzeMsg(env, r, author, deps)) made++;
  }
  return { checked: rows.length, made };
}

// Исполнитель ответил «готово / сделал» на карточку своей задачи в группе → «на проверке».
async function doneFromReply(env, msg, u, text, { send, submit }) {
  const rid = msg.reply_to_message?.message_id;
  if (!rid || !/^(готово|сделал[аи]?|выполнил[аи]?|сделано|done|tayyor|bajarildi)(?![а-яёa-z])/i.test(text)) return false;
  const m = String(msg.reply_to_message?.text || '').match(/EG-(\d{4,})/);
  if (!m) return false;
  const t = await getTicket(env, +m[1]);
  if (!t || t.assignee_id !== u.tg_id) return false;
  // Сдача идёт через проверку ботом: замечания и вопросы — в личку исполнителю, в группе только итог.
  const s = await submit(env, u, t, text.replace(/^(готово|сделал[аи]?|выполнил[аи]?|сделано|done|tayyor|bajarildi)[\s,.:!—-]*/i, '').trim());
  if (s.pending) await send(env, msg.chat.id, `🧐 ${ticketNo(t.id)}: проверяю результат, замечания отправил ${esc(u.full_name)} в личку.`, undefined, { extra: { disable_notification: true } });
  else if (s.ok) await send(env, msg.chat.id, `📨 ${s.text}`);
  else await send(env, u.tg_id, s.text);
  return true;
}

/** Кнопки карточек в группе: g:<token>:ok|no|undo|who|as:<tgId>. */
export async function onGroupCallback(env, cq, { tg, notifyAssignee, fmt, send, notifyAfterAction, submit }) {
  const ack = text => tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, ...(text ? { text, show_alert: false } : {}) });
  // Кнопки задач в группе (напоминание): t:<id>:take|review — нажать может исполнитель или руководитель.
  const tm = String(cq.data || '').match(/^t:(\d+):(take|review)$/);
  if (tm) {
    const u = await getUser(env, cq.from.id);
    if (!u || u.role === 'pending') return ack('Сначала нажмите Start в личке с ботом');
    if (tm[2] === 'review' && submit) {
      const t = await getTicket(env, +tm[1]);
      if (!t) return ack('Задача не найдена');
      const s = await submit(env, u, t, '');
      if (!s.ok && !s.pending) { const r = await send(env, u.tg_id, s.text); return ack(r?.ok ? 'Написал вам в личку' : 'Откройте бота и нажмите Start'); }
      await ack('Отправлено на проверку');
      if (s.ok && !s.pending) await send(env, cq.message.chat.id, `📨 ${esc(u.full_name)}: ${s.text}`, undefined, { extra: { disable_notification: true } });
      return;
    }
    const r = await applyAction(env, u, +tm[1], tm[2], 'из группы');
    if (!r.ok) return ack(r.error);
    await ack(tm[2] === 'take' ? 'Взято в работу' : 'Отправлено на проверку');
    if (notifyAfterAction) await notifyAfterAction(env, r.ticket, u, tm[2]);
    if (send) await send(env, cq.message.chat.id, `${tm[2] === 'take' ? '▶️' : '📨'} ${esc(u.full_name)} ${r.text}: ${ticketNo(r.ticket.id)} · ${esc(r.ticket.title)}`, undefined, { ticket_id: r.ticket.id, kind: 'group_' + tm[2], extra: { disable_notification: true } });
    return;
  }
  const m = String(cq.data || '').match(/^g:([0-9a-f]{12}):(ok|no|undo|who|as|du)(?::(\d+|d\d))?$/);
  if (!m) return ack();
  const dr = await env.DB.prepare('SELECT * FROM group_drafts WHERE token=?').bind(m[1]).first();
  if (!dr) return ack('Карточка устарела');
  const u = await getUser(env, cq.from.id);
  if (!(cq.from.id === dr.author_id || u?.role === 'admin')) return ack('Нажать может автор сообщения или админ');
  const d = JSON.parse(dr.payload), chat = cq.message.chat.id, mid = cq.message.message_id;
  const edit = (text, kb) => tg(env, 'editMessageText', { chat_id: chat, message_id: mid, parse_mode: 'HTML', text, reply_markup: { inline_keyboard: kb || [] } }).catch(() => {});
  const users = await activeUsers(env);
  if (m[2] === 'who') {
    const rows = users.filter(x => x.tg_id !== d.author_id).slice(0, 12).map(x => [{ text: x.full_name, callback_data: `g:${m[1]}:as:${x.tg_id}` }]);
    await ack(); return edit(`👤 Кому задача «${esc(d.title)}»?`, rows);
  }
  if (m[2] === 'du') {
    const due = dueChoice(m[3]);
    if (!due) return ack();
    Object.assign(d, { due_at: due, due_explicit: true, dueText: fmt(due) });
    await env.DB.prepare('UPDATE group_drafts SET payload=? WHERE token=?').bind(JSON.stringify(d), m[1]).run();
    const a = users.find(x => x.tg_id === d.assignee_id);
    if (dr.ticket_id > 0) {
      await env.DB.prepare('UPDATE tickets SET due_at=?, updated_at=? WHERE id=?').bind(due, iso(), dr.ticket_id).run();
      const t = await getTicket(env, dr.ticket_id);
      if (send && t.assignee_id !== d.author_id) await send(env, t.assignee_id, `🕒 Срок по ${ticketNo(t.id)} · ${esc(t.title)}: ${fmt(due)}`, undefined, { ticket_id: t.id, kind: 'due_set' });
      await ack('Срок поставлен');
      return edit(`✅ Записал ${ticketNo(t.id)}: ${draftLine(d, a)}`, [[{ text: '↩️ Отменить', callback_data: `g:${m[1]}:undo` }]]);
    }
    await ack('Срок поставлен');
    return edit(`📝 Похоже на задачу: ${draftLine(d, a)}`, [[{ text: '✅ Создать', callback_data: `g:${m[1]}:ok` }, { text: '👤 Исполнитель', callback_data: `g:${m[1]}:who` }, { text: '✖ Не задача', callback_data: `g:${m[1]}:no` }]]);
  }
  if (m[2] === 'no') { await env.DB.prepare('DELETE FROM group_drafts WHERE token=?').bind(m[1]).run(); await ack('Ок'); return tg(env, 'deleteMessage', { chat_id: chat, message_id: mid }).catch(() => {}); }
  if (m[2] === 'undo') {
    if (dr.ticket_id) await env.DB.prepare("UPDATE tickets SET status='closed', closed_at=?, updated_at=?, block_reason='отменено' WHERE id=? AND status='new'").bind(iso(), iso(), dr.ticket_id).run();
    await env.DB.prepare('DELETE FROM group_drafts WHERE token=?').bind(m[1]).run();
    await ack('Отменено'); return edit(`↩️ Отменено: ${esc(d.title)}`);
  }
  if (m[2] === 'as') {
    if (!(await canAssign(env, await getUser(env, d.author_id), await getUser(env, +m[3])))) return ack('Этому человеку задачу поставить нельзя (иерархия)');
    d.assignee_id = +m[3];
    if (dr.ticket_id) await env.DB.prepare("UPDATE tickets SET assignee_id=?, updated_at=? WHERE id=? AND status='new'").bind(d.assignee_id, iso(), dr.ticket_id).run();
    else await env.DB.prepare('UPDATE group_drafts SET payload=? WHERE token=?').bind(JSON.stringify(d), m[1]).run();
    if (!dr.ticket_id) { await ack(); const a = users.find(x => x.tg_id === d.assignee_id); return edit(`📝 Похоже на задачу: ${draftLine(d, a)}`, [[{ text: '✅ Создать', callback_data: `g:${m[1]}:ok` }, { text: '✖ Не задача', callback_data: `g:${m[1]}:no` }]]); }
    const t = await getTicket(env, dr.ticket_id);
    await notifyAssignee(env, t, d.author_id);
    await ack('Исполнитель изменён'); return edit(`✅ Записал ${ticketNo(t.id)}: ${draftLine(d, users.find(x => x.tg_id === d.assignee_id))}`, [[{ text: '↩️ Отменить', callback_data: `g:${m[1]}:undo` }]]);
  }
  // ok
  if (dr.ticket_id) return ack('Уже создано');
  if (!d.assignee_id) { await ack('Выберите исполнителя'); const rows = users.filter(x => x.tg_id !== d.author_id).slice(0, 12).map(x => [{ text: x.full_name, callback_data: `g:${m[1]}:as:${x.tg_id}` }]); return edit(`👤 Кому задача «${esc(d.title)}»?`, rows); }
  const done = await env.DB.prepare('UPDATE group_drafts SET ticket_id=-1 WHERE token=? AND ticket_id IS NULL').bind(m[1]).run();
  if (!done.meta.changes) return ack('Уже создано');
  const id = await createTicket(env, d);
  await env.DB.prepare('UPDATE tickets SET group_id=? WHERE id=?').bind(chat, id).run();
  await env.DB.prepare('UPDATE group_drafts SET ticket_id=? WHERE token=?').bind(id, m[1]).run();
  const t = await getTicket(env, id);
  await notifyAssignee(env, t, d.author_id);
  await ack('Создано');
  return edit(`✅ Записал ${ticketNo(id)}: ${draftLine(d, users.find(x => x.tg_id === d.assignee_id))}`, [[{ text: '↩️ Отменить', callback_data: `g:${m[1]}:undo` }]]);
}
