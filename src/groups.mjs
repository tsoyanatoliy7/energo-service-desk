import { onAutoMessage } from './autotask.mjs';
// Бот в рабочих группах Telegram (решение Анатолия 07.12.2026: сначала маркетинг, потом другие группы,
// в конце — группы с клиентами). Группа привязана к отделу:
//  • подключает бота только админ Service Desk (иначе бот выходит из группы);
//  • в группу идут новости по задачам отдела (новая, закрыта) и дневной/недельный отчёт отдела;
//  • задачу из группы ставят, упомянув @бота или ответив на его сообщение: черновик приходит автору в личку.
import { iso, ticketNo, getUser } from './db.mjs';
import { DEPARTMENTS } from './team.mjs';
import { isDeskAdmin } from './teamdir.mjs';
import { isOwner } from './review.mjs';
import { isTechTitle } from './tech.mjs';
import { isCcTitle, takeJoinMode } from './learn.mjs';
/** «Напиши в группу [название]: текст» / «Опубликуй в группе …: …». [1]/[2] — название группы (может не быть), [3] — текст. */
// 18.12 Анатолий: «Спроси в группе Operational в разделе информационный портал "кто будет пиццу на обед?"» — это публикация, не задача.
const POST_VERB = /^(?:пожалуйста[,\s]+)?(?:спроси(?:те)?|напиши(?:те)?|сообщи(?:те)?|опубликуй(?:те)?|отправь(?:те)?|объяви(?:те)?|передай(?:те)?|задай(?:те)? вопрос|выложи(?:те)?|кинь(?:те)?)(?![а-яё])/i;
/** Разбор команды публикации: {header, body, topic} или null. Текст — в кавычках или после двоеточия. */
export function parsePost(text) {
  const s = String(text || '').trim();
  if (!POST_VERB.test(s) || !/групп|чат|тем[еуы]|раздел/i.test(s)) return null;
  let body = null, header = s;
  const q = s.match(/[«"“„]([\s\S]{2,3500})[»"”“]\s*[.!]?\s*$/);
  if (q) { body = q[1]; header = s.slice(0, q.index); }
  else { const i = s.indexOf(':'); if (i > 0) { body = s.slice(i + 1); header = s.slice(0, i); } }
  body = String(body || '').trim();
  if (body.length < 2) return null;
  const tm = header.match(/(?:в\s+)?(?:раздел[еау]?|тем[еуа]|топик[еа]?|ветк[еуа])\s+[«"“]?(.+?)[»"”]?\s*$/i);
  return { header: header.toLowerCase(), body, topic: tm ? tm[1].trim().toLowerCase() : '' };
}
/** Какая группа названа в шапке команды: по значимым словам названия; одна офисная — по умолчанию. */
export function pickGroup(groups, header) {
  const words = g => String(g.title || '').toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, ' ').split(/\s+/).filter(w => w.length >= 4 && w !== 'energo');
  const hit = groups.filter(g => words(g).some(w => header.includes(w)));
  if (hit.length === 1) return hit[0];
  if (!hit.length && !/групп[еуы]\s+\S/.test(header.replace(/групп[еуы]\s+(в|по)\s/, ''))) { const o = groups.filter(g => g.mode === 'office'); if (o.length === 1) return o[0]; }
  return null;
}
/** Темы (топики) групп-форумов: Telegram не отдаёт боту список, запоминаем по сообщениям. */
export async function rememberTopic(env, msg) {
  const tid = msg?.message_thread_id;
  const name = msg?.forum_topic_created?.name || msg?.forum_topic_edited?.name || msg?.reply_to_message?.forum_topic_created?.name;
  if (!msg?.chat?.is_forum || !tid || !name) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS group_topics (chat_id INTEGER NOT NULL, thread_id INTEGER NOT NULL, name TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(chat_id, thread_id))').run();
  await env.DB.prepare('INSERT INTO group_topics(chat_id,thread_id,name,at) VALUES(?,?,?,?) ON CONFLICT(chat_id,thread_id) DO UPDATE SET name=excluded.name, at=excluded.at').bind(msg.chat.id, tid, String(name).slice(0, 120), iso()).run();
}
export async function findTopic(env, chatId, topic) {
  if (!topic) return { thread_id: null };
  const rows = (await env.DB.prepare('SELECT thread_id, name FROM group_topics WHERE chat_id=?').bind(chatId).all().catch(() => null))?.results || [];
  const t = topic.replace(/[«»"“”]/g, '').trim();
  const r = rows.find(x => x.name.toLowerCase() === t) || rows.find(x => x.name.toLowerCase().includes(t) || t.includes(x.name.toLowerCase()));
  return r ? { thread_id: r.thread_id, name: r.name } : { missing: true, known: rows.map(x => x.name) };
}

export const GROUP_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS tg_groups (chat_id INTEGER PRIMARY KEY, title TEXT NOT NULL, department TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, added_by INTEGER, created_at TEXT NOT NULL)`,
];
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

export function guessDepartment(title) {
  const t = String(title || '').toLowerCase();
  if (/маркет|smm|бренд|market/.test(t)) return 'Операционный';
  if (/операц|opera/.test(t)) return 'Операционный';
  if (/развит|develop|локац|установ/.test(t)) return 'Развитие';
  if (/финан|оплат|бух|казн|financ|pay/.test(t)) return 'Финансы';
  if (/tech|техн|\bit\b|продукт|разработ|dev/.test(t)) return 'Продукт/IT';
  return 'Общее';
}

export async function activeGroups(env, department) {
  // Группа статусов станций (mode tech) — только для наблюдения: ни новостей, ни отчётов.
  const q = department ? env.DB.prepare("SELECT * FROM tg_groups WHERE active=1 AND COALESCE(mode,'') NOT IN ('tech','cc','intake','office') AND department=?").bind(department) : env.DB.prepare("SELECT * FROM tg_groups WHERE active=1 AND COALESCE(mode,'') NOT IN ('tech','cc','intake','office')");
  return (await q.all()).results || [];
}

// Бота добавили в группу / убрали из неё.
export async function onMyChatMember(env, mcm, { send, tg }) {
  const chat = mcm?.chat;
  if (!chat || !['group', 'supergroup'].includes(chat.type)) return;
  const st = mcm.new_chat_member?.status;
  if (st === 'left' || st === 'kicked') { await env.DB.prepare('UPDATE tg_groups SET active=0 WHERE chat_id=?').bind(chat.id).run(); return; }
  if (st !== 'member' && st !== 'administrator') return;
  // Бот уже в группе и его просто повысили/понизили (например, владелец группы сделал админом) — ничего не делаем.
  const was = mcm.old_chat_member?.status;
  if (was === 'member' || was === 'administrator' || was === 'restricted') {
    const known = await env.DB.prepare('SELECT 1 FROM tg_groups WHERE chat_id=? AND active=1').bind(chat.id).first();
    if (known) return;
  }
  if (/оплат|плат[её]ж|сч[её]т|to['ʻ’`]?lov|EnerGoDoc/i.test(chat.title || '') || (env.PAY_CHAT_ID && String(chat.id) === String(env.PAY_CHAT_ID))) {
    await send(env, chat.id, 'Здесь работает бот оплат. Service Desk в группу оплат не подключается, чтобы не дублировать сообщения. Выхожу.');
    await tg(env, 'leaveChat', { chat_id: chat.id }).catch(() => {});
    return;
  }
  const adder = await getUser(env, mcm.from?.id);
  const listed = await isDeskAdmin(env, mcm.from?.id);
  if (adder?.role !== 'admin' && !listed) {
    await send(env, chat.id, 'Подключить EnerGo Service Desk к группе может только администратор. Выхожу из группы.');
    await tg(env, 'leaveChat', { chat_id: chat.id }).catch(() => {});
    return;
  }
  // Тихие группы (Анатолий 09.12): Energo-Tech — статусы станций; колл-центр — жалобы по станциям. Бот туда не пишет.
  // 11.12: бот попал в клиентскую группу и написал приветствие. Теперь ЛЮБАЯ новая группа подключается молча (cc);
  // рабочий режим (задачи из переписки, новости) включается вручную флагом next_join_mode=work или правкой tg_groups.
  const jm = await takeJoinMode(env);
  const silent = isTechTitle(chat.title) ? 'tech' : jm === 'work' ? null : (jm || 'cc');
  if (silent === 'tech' || silent === 'cc') {
    await env.DB.prepare(`INSERT INTO tg_groups(chat_id,title,department,active,auto,mode,added_by,created_at) VALUES(?,?,?,1,0,?,?,?)
      ON CONFLICT(chat_id) DO UPDATE SET title=excluded.title, active=1, auto=0, mode=excluded.mode`).bind(chat.id, String(chat.title || '').slice(0, 120), 'Продукт/IT', silent, mcm.from.id, iso()).run();
    return;
  }
  const dep = guessDepartment(chat.title);
  // Все группы — с разбором переписки (Анатолий 07.12: бот сам забирает поручения и отправляет по маршруту).
  await env.DB.prepare(`INSERT INTO tg_groups(chat_id,title,department,active,auto,added_by,created_at) VALUES(?,?,?,1,1,?,?)
    ON CONFLICT(chat_id) DO UPDATE SET title=excluded.title, active=1, auto=1`).bind(chat.id, String(chat.title || '').slice(0, 120), dep, mcm.from.id, iso()).run();
  const g = await env.DB.prepare('SELECT department FROM tg_groups WHERE chat_id=?').bind(chat.id).first();
  await send(env, chat.id, introText(env, g.department));
}

export function introText(env, department) {
  const bot = env.BOT_USERNAME ? '@' + env.BOT_USERNAME : 'бота';
  return `👋 EnerGo Service Desk подключён. Отдел группы: <b>${esc(department)}</b>.\n\n` +
    `• Я читаю переписку группы и сам замечаю поручения руководителей: записываю задачу и отправляю исполнителю. Для этого меня нужно сделать <b>администратором группы</b> (права можно все снять).\n` +
    `• Можно и напрямую: «${bot} Рушана, подготовь пост к акции до пятницы», черновик пришлю в личку.\n` +
    `• Сюда буду писать новые и закрытые задачи отдела и отчёт в 09:00.\n` +
    `• Чтобы получать черновики, один раз нажмите Start в личке с ${bot}.\n` +
    `• Админ может сменить отдел: /dept ${DEPARTMENTS.join(' | ')}`;
}

// Сообщение в группе. Возвращает true, если обработано.
export async function onGroupMessage(env, msg, { send, tg, handleText, notifyAssignee, fmt, submit }) {
  const chat = msg.chat, from = msg.from, text0 = (msg.text || msg.caption || '').trim();
  await rememberTopic(env, msg).catch(() => {});
  const g = await env.DB.prepare('SELECT * FROM tg_groups WHERE chat_id=? AND active=1').bind(chat.id).first();
  if (!g) return true;
  const bot = String(env.BOT_USERNAME || '').toLowerCase();
  const mention = bot && text0.toLowerCase().includes('@' + bot);
  const reply = bot && String(msg.reply_to_message?.from?.username || '').toLowerCase() === bot;
  const dept = text0.match(/^\/dept(?:@\w+)?\s+(.+)$/i);
  const u = await getUser(env, from.id);
  if (dept) {
    const listed = await isDeskAdmin(env, from.id);
    if (u?.role !== 'admin' && !listed) return true;
    const d = DEPARTMENTS.find(x => x.toLowerCase() === dept[1].trim().toLowerCase());
    if (!d) { await send(env, chat.id, 'Такого отдела нет. Варианты: ' + DEPARTMENTS.join(', ')); return true; }
    await env.DB.prepare('UPDATE tg_groups SET department=? WHERE chat_id=?').bind(d, chat.id).run();
    await send(env, chat.id, `Готово: группа привязана к отделу «${esc(d)}».`);
    return true;
  }
  if (!mention && (!reply || g.auto)) {
    // Группы в режиме auto (решение Анатолия 07.12): бот сам находит задачи в переписке.
    if (g.auto) await onAutoMessage(env, g, msg, { send, tg, notifyAssignee, fmt, submit }).catch(e => console.error('auto', e?.stack || e));
    return true; // в остальных группах обычную переписку бот не читает и не хранит
  }
  const text = text0.replace(new RegExp('@' + bot, 'ig'), '').replace(/^\/\w+(@\w+)?/, '').trim();
  if (!u || u.role === 'pending') {
    await send(env, chat.id, `${esc(from.first_name || '')}, вы ещё не в Service Desk. Нажмите Start в личке с @${esc(env.BOT_USERNAME)}, руководитель подтвердит доступ.`);
    return true;
  }
  if (!text) return true;
  // 18.12 Анатолий: «@бот напиши в группу: …» от руководителя — бот публикует текст здесь же.
  const pp = parsePost(text);
  if (pp && ['admin', 'director'].includes(u.role)) {
    // Здесь же; тема — названная или та, где написали команду.
    const tp = pp.topic ? await findTopic(env, chat.id, pp.topic) : { thread_id: msg.message_thread_id || null };
    if (tp.missing) { await send(env, u.tg_id, `Не знаю тему «${esc(pp.topic)}» в «${esc(chat.title)}». Напишите команду прямо в этой теме.`); return true; }
    await send(env, chat.id, esc(pp.body), undefined, { kind: 'announce', extra: tp.thread_id ? { message_thread_id: tp.thread_id } : {} });
    return true;
  }
  const ok = await handleText(env, u, u.tg_id, text);
  if (ok && ok.ok === false) {
    await send(env, chat.id, `${esc(from.first_name || '')}, не могу написать вам в личку. Откройте @${esc(env.BOT_USERNAME)} и нажмите Start, потом повторите.`);
  } else {
    await tg(env, 'setMessageReaction', { chat_id: chat.id, message_id: msg.message_id, reaction: [{ type: 'emoji', emoji: '👀' }] }).catch(() => {});
  }
  return true;
}

// Новости по задачам отдела в его группы.
export async function groupNotice(env, t, kind, send) {
  const groups = await activeGroups(env, t.assignee_department);
  if (!groups.length) return;
  if (t.parent_id && t.parent_id !== t.id) return; // общая задача: в группу одна карточка (по первой части)
  const head = kind === 'new' ? '🆕 Новая задача' : kind === 'closed' ? '✅ Закрыта' : '📌';
  const parts = t.parent_id ? ((await env.DB.prepare('SELECT a.full_name FROM tickets t JOIN users a ON a.tg_id=t.assignee_id WHERE t.parent_id=? ORDER BY t.id').bind(t.parent_id).all()).results || []).map(x => x.full_name) : null;
  const text = `${head} ${ticketNo(t.id)} · ${esc(t.title)}\n${parts && parts.length > 1 ? 'Исполнители: ' + parts.map(esc).join(', ') : 'Исполнитель: ' + esc(t.assignee_name)}${kind === 'new' ? `\nПоставил: ${esc(t.author_name)}` : ''}`;
  // В группе публикуем задачи только её «хозяина» (решение Анатолия 07.12): Express — Анатолий, маркетинг — Виктор.
  // post_from не задан: группа 24/7 — только владелец; остальные — все задачи отдела.
  const fromOwner = await isOwner(env, t.author_id);
  for (const g of groups) {
    if (String(g.chat_id) === String(t.group_id)) continue; // в группу-источник карточка уже есть
    if (g.post_from ? !String(g.post_from).split(',').map(x => x.trim()).includes(String(t.author_id)) : (g.allday && !fromOwner)) continue;
    await send(env, g.chat_id, text);
  }
}
