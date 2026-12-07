// Разовые поручения боту от Claude (по просьбе Анатолия): строка в D1 bot_jobs, выполняется при ближайшем запросе
// к воркеру (в т.ч. /health) или в cron. Писать в bot_jobs может только тот, у кого есть доступ к базе в Cloudflare.
//   kind 'remind': {chat_id, tg_id, name, author_id, intro, tasks:[{title, description, due_at, priority, note}]}
//     → человек заводится в боте, по каждому пункту создаётся задача, в группу уходит напоминание с отметкой и кнопками.
import { ensureSchema, iso, ticketNo, createTicket, getTicket } from './db.mjs';
import { ensureMember } from './autotask.mjs';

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
    try { result = j.kind === 'remind' ? await remind(env, JSON.parse(j.payload), { send, fmt }) : { error: 'unknown kind' }; }
    catch (e) { result = { error: String(e?.message || e).slice(0, 200) }; }
    await env.DB.prepare('UPDATE bot_jobs SET result=? WHERE id=?').bind(JSON.stringify(result).slice(0, 2000), j.id).run();
  }
  return jobs.length;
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
