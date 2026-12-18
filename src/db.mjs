// База D1. Схема совместима по смыслу с v6 Виктора (users, tickets, events, nl_sources,
// sessions, processed_updates, settings) + станции, блокер, журнал уведомлений.
import { STATIONS } from './stations.mjs';

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS tg_groups (chat_id INTEGER PRIMARY KEY, title TEXT NOT NULL, department TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, added_by INTEGER, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS users (tg_id INTEGER PRIMARY KEY, full_name TEXT NOT NULL, username TEXT, role TEXT NOT NULL DEFAULT 'pending', department TEXT NOT NULL DEFAULT 'Общее', aliases TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tickets (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT NOT NULL, priority TEXT NOT NULL DEFAULT 'P2', due_at TEXT NOT NULL, author_id INTEGER NOT NULL, assignee_id INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'new', station TEXT, block_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id INTEGER NOT NULL, actor_id INTEGER NOT NULL, event_type TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS nl_sources (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id INTEGER NOT NULL, actor_id INTEGER NOT NULL, action TEXT NOT NULL, source_lang TEXT NOT NULL, source_text TEXT NOT NULL, normalized_ru TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS sessions (tg_id INTEGER PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, token TEXT, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS processed_updates (update_id INTEGER PRIMARY KEY, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id INTEGER, tg_id INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS stations (id TEXT PRIMARY KEY, devices INTEGER, power_kw INTEGER, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS ix_tickets_assignee_status ON tickets (assignee_id,status)`,
  `CREATE INDEX IF NOT EXISTS ix_tickets_due ON tickets (due_at,status)`,
  `CREATE INDEX IF NOT EXISTS ix_events_ticket ON events (ticket_id)`,
  `CREATE INDEX IF NOT EXISTS ix_notif_ticket ON notifications (ticket_id,kind)`,
];

let ready = false;
export async function ensureSchema(env) {
  if (ready) return;
  for (const sql of SCHEMA) await env.DB.prepare(sql).run();
  const { AUTO_SCHEMA, AUTO_MIGRATIONS } = await import('./autotask.mjs');
  for (const sql of AUTO_SCHEMA) await env.DB.prepare(sql).run();
  await env.DB.prepare((await import('./review.mjs')).REVIEW_SCHEMA).run();
  for (const sql of AUTO_MIGRATIONS) await env.DB.prepare(sql).run().catch(() => {}); // колонка уже есть
  const { LEARN_SCHEMA } = await import('./learn.mjs');
  for (const sql of LEARN_SCHEMA) await env.DB.prepare(sql).run();
  const { INTAKE_SCHEMA } = await import('./intake.mjs');
  for (const sql of INTAKE_SCHEMA) await env.DB.prepare(sql).run();
  const { CCMATCH_SCHEMA } = await import('./ccmatch.mjs');
  for (const sql of CCMATCH_SCHEMA) await env.DB.prepare(sql).run();
  const { KB_SCHEMA, syncKb } = await import('./kb.mjs');
  for (const sql of KB_SCHEMA) await env.DB.prepare(sql).run();
  await syncKb(env).catch(e => console.error('kb', e?.stack || e));
  const { TECH_SCHEMA, TECH_MIGRATIONS } = await import('./tech.mjs');
  for (const sql of TECH_SCHEMA) await env.DB.prepare(sql).run();
  for (const sql of TECH_MIGRATIONS) await env.DB.prepare(sql).run().catch(() => {});
  await (await import('./timers.mjs')).timersSchema(env);
  const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM stations').first();
  // Один batch вместо 109 отдельных запросов: на бесплатном тарифе лимит 50 подзапросов на вызов.
  if (!c || c.n < STATIONS.length) {
    const now = iso();
    const st = env.DB.prepare('INSERT OR IGNORE INTO stations(id,devices,power_kw,updated_at) VALUES(?,?,?,?)');
    const rows = STATIONS.map(([id, dev, kw]) => st.bind(id, dev, kw, now));
    if (env.DB.batch) await env.DB.batch(rows); else for (const r of rows) await r.run();
  }
  ready = true;
}
export const resetSchemaFlag = () => { ready = false; };

export const iso = (ms = Date.now()) => new Date(ms).toISOString();
export const ticketNo = id => 'EG-' + String(id).padStart(4, '0');
export const STATUS_RU = { new: 'Новая', in_progress: 'В работе', blocked: 'Блокер', review: 'На проверке', closed: 'Закрыта' };

export async function getUser(env, tgId) {
  return env.DB.prepare('SELECT * FROM users WHERE tg_id=?').bind(tgId).first();
}
export async function activeUsers(env) {
  const r = await env.DB.prepare("SELECT * FROM users WHERE role IN ('admin','director','manager','employee') ORDER BY full_name").all();
  return r.results || [];
}
export async function getTicket(env, id) {
  return env.DB.prepare(`SELECT t.*, a.full_name AS assignee_name, a.department AS assignee_department, u.full_name AS author_name
    FROM tickets t JOIN users a ON a.tg_id=t.assignee_id JOIN users u ON u.tg_id=t.author_id WHERE t.id=?`).bind(id).first();
}
export async function addEvent(env, ticketId, actorId, type, detail = '') {
  await env.DB.prepare('INSERT INTO events(ticket_id,actor_id,event_type,detail,created_at) VALUES(?,?,?,?,?)')
    .bind(ticketId, actorId, type, detail, iso()).run();
}
export async function createTicket(env, d) {
  const now = iso();
  // Задача по станции получает статусы Energo-Tech за сутки (правило 1, Анатолий 09.12).
  const stNo = +String(d.station || '').match(/(\d+)/)?.[1] || 0;
  if (stNo && !/^\[Energo-Tech\]/.test(d.title || '') && !/Energo-Tech за/.test(d.description || '')) {
    const dg = await (await import('./tech.mjs')).statusDigest(env, stNo).catch(() => '');
    if (dg) d = { ...d, description: `${d.description || ''}\n\n${dg}`.trim() };
  }
  const r = await env.DB.prepare(`INSERT INTO tickets(title,description,priority,due_at,author_id,assignee_id,status,station,created_at,updated_at)
    VALUES(?,?,?,?,?,?,'new',?,?,?)`).bind(d.title, d.description, d.priority, d.due_at, d.author_id, d.assignee_id, d.station || null, now, now).run();
  const id = r.meta.last_row_id;
  if (d.next_assignee) await env.DB.prepare('UPDATE tickets SET next_assignee=? WHERE id=?').bind(d.next_assignee, id).run();
  await addEvent(env, id, d.author_id, 'created', d.title);
  if (d.source_text) {
    await env.DB.prepare('INSERT INTO nl_sources(ticket_id,actor_id,action,source_lang,source_text,normalized_ru,created_at) VALUES(?,?,?,?,?,?,?)')
      .bind(id, d.author_id, 'create', d.source_lang || 'ru', d.source_text, d.title, now).run();
  }
  return id;
}

// Переходы статусов: кто и откуда может перевести задачу.
export const ACTIONS = {
  take:   { from: ['new'], to: 'in_progress', who: 'assignee', ru: 'принял(а) в работу' },
  review: { from: ['in_progress', 'blocked'], to: 'review', who: 'assignee', ru: 'отправил(а) на проверку' },
  block:  { from: ['new', 'in_progress'], to: 'blocked', who: 'assignee', ru: 'сообщил(а) о блокере' },
  unblock:{ from: ['blocked'], to: 'in_progress', who: 'assignee', ru: 'снял(а) блокер' },
  accept: { from: ['review'], to: 'closed', who: 'reviewer', ru: 'принял(а) и закрыл(а)' },
  return: { from: ['review'], to: 'in_progress', who: 'reviewer', ru: 'вернул(а) в работу' },
  // 18.12 Анатолий: постановщик/руководитель закрывает выполненную задачу прямо из уведомления, без сдачи «на проверку».
  close:  { from: ['new', 'in_progress', 'blocked'], to: 'closed', who: 'reviewer', ru: 'закрыл(а) как выполненную' },
};
export const canRead = (u, t) => !!u && !!t && (u.role === 'admin' || u.role === 'director' || u.tg_id === t.assignee_id || u.tg_id === t.author_id || (u.role === 'manager' && u.department === t.assignee_department));
export const canReview = (u, t) => !!u && !!t && (u.role === 'admin' || u.role === 'director' || (u.role === 'manager' && (u.tg_id === t.author_id || u.department === t.assignee_department)));

export async function applyAction(env, user, ticketId, action, detail = '') {
  const a = ACTIONS[action];
  if (!a) return { ok: false, error: 'Неизвестное действие' };
  const t = await getTicket(env, ticketId);
  if (!t) return { ok: false, error: 'Задача не найдена' };
  const allowed = a.who === 'assignee' ? (user.tg_id === t.assignee_id || canReview(user, t)) : canReview(user, t);
  if (!allowed) return { ok: false, error: 'Нет прав на это действие' };
  if (!a.from.includes(t.status)) return { ok: false, error: `Сейчас статус «${STATUS_RU[t.status]}», действие недоступно` };
  const now = iso();
  // Оптимистичная проверка: меняем только если статус не изменился с момента чтения.
  // Таймеры (16.12): принятие — первый выход из «Новая»; выполнение — сдача на проверку, возврат его сбрасывает.
  const acc = t.accepted_at || (t.status === 'new' && action !== 'close' ? now : null);
  const done = action === 'review' ? now : action === 'return' ? null : (action === 'accept' || action === 'close') ? (t.done_at || now) : (t.done_at || null);
  const r = await env.DB.prepare(`UPDATE tickets SET status=?, updated_at=?, closed_at=?, block_reason=?, accepted_at=?, done_at=? WHERE id=? AND status=?`)
    .bind(a.to, now, a.to === 'closed' ? now : null, action === 'block' ? (detail || 'без причины') : (a.to === 'in_progress' ? null : t.block_reason), acc, done, ticketId, t.status).run();
  if (!r.meta.changes) return { ok: false, error: 'Задачу только что изменил кто-то другой, обновите' };
  await addEvent(env, ticketId, user.tg_id, action, detail);
  const nt = await getTicket(env, ticketId);
  // Самообучение (Анатолий 09.12): принятая задача по станции → «проблема → диагноз → что сделали».
  if (a.to === 'closed' && nt?.station) await (await import('./learn.mjs')).recordFix(env, nt).catch(e => console.error('learn', e?.stack || e));
  return { ok: true, ticket: nt, text: a.ru };
}
