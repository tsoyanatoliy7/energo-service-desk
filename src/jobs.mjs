// Разовые поручения боту от Claude (по просьбе Анатолия): строка в D1 bot_jobs, выполняется при ближайшем запросе
// к воркеру (в т.ч. /health) или в cron. Писать в bot_jobs может только тот, у кого есть доступ к базе в Cloudflare.
//   kind 'remind': {chat_id, tg_id, name, author_id, intro, tasks:[{title, description, due_at, priority, note}]}
//     → человек заводится в боте, по каждому пункту создаётся задача, в группу уходит напоминание с отметкой и кнопками.
//   kind 'ask': {tg_id | email, topic, text, days} → запрос в личку и приём ответов в базу знаний (collect.mjs).
import { ensureSchema, iso, ticketNo, createTicket, getTicket } from './db.mjs';
import { ensureMember } from './autotask.mjs';
import { ask } from './collect.mjs';

export const JOBS_SCHEMA = `CREATE TABLE IF NOT EXISTS bot_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, done_at TEXT, result TEXT)`;
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

export async function runJobs(env, { send, fmt }) {
  await ensureSchema(env);
  await env.DB.prepare(JOBS_SCHEMA).run();
  const jobs = (await env.DB.prepare('SELECT * FROM bot_jobs WHERE done_at IS NULL ORDER BY id LIMIT 3').all()).results || [];
  for (const j of jobs) {
    // Сначала помечаем, чтобы параллельный запрос не выполнил второй раз.
    const lock = await env.DB.prepare('UPDATE bot_jobs SET done_at=? WHERE id=? AND done_at IS NULL').bind(iso(), j.id).run();
    if (!lock.meta.changes) continue;
    let result;
    try { result = j.kind === 'remind' ? await remind(env, JSON.parse(j.payload), { send, fmt }) : j.kind === 'cleanup' ? await cleanup(env, JSON.parse(j.payload)) : j.kind === 'task' ? await task(env, JSON.parse(j.payload), { send, fmt }) : j.kind === 'ask' ? await ask(env, JSON.parse(j.payload), { send }) : { error: 'unknown kind' }; }
    catch (e) { result = { error: String(e?.message || e).slice(0, 200) }; }
    await env.DB.prepare('UPDATE bot_jobs SET result=? WHERE id=?').bind(JSON.stringify(result).slice(0, 2000), j.id).run();
  }
  return jobs.length;
}

// kind 'task': {chat_id, msg_id, author_id, assignee_id, title, source_text, priority} — задача из сообщения группы,
// которое бот не увидел (не был админом): карточка в группе с кнопками срока, исполнителю в личку.
async function task(env, p, { send, fmt }) {
  const { recordTask } = await import('./autotask.mjs');
  const { notifyAssignee } = await import('./bot.mjs');
  const { getUser } = await import('./db.mjs');
  const { dueChoice } = await import('./rules.mjs');
  const a = await getUser(env, p.assignee_id);
  const due = p.due_at || dueChoice('d3');
  const d = { title: p.title, description: p.description || 'Уточнит исполнитель: что считать готовым', priority: p.priority || 'P2', due_at: due, due_explicit: !!p.due_at, dueText: p.due_at ? fmt(due) : '❓ не указан', author_id: p.author_id, assignee_id: a.tg_id, source_text: p.source_text || null, source_lang: 'ru' };
  const id = await recordTask(env, p.chat_id, p.msg_id, d, a, { send, notifyAssignee });
  return { ok: true, ticket: id };
}

// kind 'cleanup': {chat_id, from, to, keep:[]} — удалить СВОИ сообщения бота в группе в диапазоне id (по просьбе Анатолия).
// Чужие сообщения не трогаем: своё сообщение бот узнаёт по ответу Telegram на правку (чужое «can't be edited»).
async function cleanup(env, p) {
  const { tg } = await import('./bot.mjs');
  const keep = new Set((p.keep || []).map(Number)), deleted = [], batch = 35;
  let id = p.from;
  for (; id <= p.to && id < p.from + batch; id++) {
    if (keep.has(id)) continue;
    const r = await tg(env, 'editMessageReplyMarkup', { chat_id: p.chat_id, message_id: id, reply_markup: { inline_keyboard: [] } }).catch(() => null);
    const own = r?.ok || /not modified/i.test(r?.description || '');
    if (own) { const d = await tg(env, 'deleteMessage', { chat_id: p.chat_id, message_id: id }).catch(() => null); if (d?.ok) deleted.push(id); }
  }
  if (id <= p.to) await env.DB.prepare('INSERT INTO bot_jobs(kind,payload,created_at) VALUES(?,?,?)').bind('cleanup', JSON.stringify({ ...p, from: id }), iso()).run();
  return { deleted, next: id <= p.to ? id : null };
}

async function remind(env, p, { send, fmt }) {
  const who = await ensureMember(env, { id: p.tg_id, first_name: p.name });
  const ids = [];
  for (const t of p.tasks) {
    const id = await createTicket(env, { title: t.title, description: t.description || 'Уточнит исполнитель', priority: t.priority || 'P2', due_at: t.due_at, author_id: p.author_id, assignee_id: who.tg_id, source_text: t.source || null });
    await env.DB.prepare('UPDATE tickets SET group_id=? WHERE id=?').bind(p.chat_id, id).run();
    ids.push(id);
  }
  const lines = [];
  for (let i = 0; i < ids.length; i++) {
    const t = await getTicket(env, ids[i]), src = p.tasks[i];
    lines.push(`${i + 1}. <b>${ticketNo(t.id)}</b> · ${esc(t.title)}\n    Срок: ${fmt(t.due_at)}${src.note ? ` · ${esc(src.note)}` : ''}`);
  }
  const text = `🔔 <a href="tg://user?id=${Number(p.tg_id)}">${esc(p.name)}</a>, ${esc(p.intro || 'напоминание по задачам')}\n\n${lines.join('\n')}\n\nНажмите «Взять» под задачей, когда начнёте, и «Сдать», когда закончите. Чтобы задачи приходили и в личку, один раз нажмите Start в @${esc(env.BOT_USERNAME || '')}.`;
  const kb = { inline_keyboard: ids.map(id => [{ text: `▶️ Взять ${ticketNo(id)}`, callback_data: `t:${id}:take` }, { text: `✅ Сдать ${ticketNo(id)}`, callback_data: `t:${id}:review` }]) };
  const r = await send(env, p.chat_id, text, kb, { kind: 'remind_group' });
  return { ok: !!r?.ok, tickets: ids, message_id: r?.result?.message_id || null, error: r?.ok ? null : r?.description };
}
