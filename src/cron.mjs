// Расписания (Cron в UTC): каждый час — напоминания; 13:00 UTC (18:00 Ташкент) — дневной отчёт;
// понедельник 04:10 UTC (09:10 Ташкент) — недельный отчёт.
import { iso, ticketNo } from './db.mjs';
import { send, reportText, fmt } from './bot.mjs';
import { activeGroups } from './groups.mjs';

export async function hourly(env, now = Date.now()) {
  // 1) За час до срока — одно напоминание.
  const soon = (await env.DB.prepare(`SELECT t.* FROM tickets t WHERE t.status IN ('new','in_progress','blocked') AND t.due_at > ? AND t.due_at <= ?`)
    .bind(iso(now), iso(now + 3600e3)).all()).results || [];
  for (const t of soon) {
    const was = await env.DB.prepare(`SELECT 1 FROM notifications WHERE ticket_id=? AND kind='reminder' AND status='sent'`).bind(t.id).first();
    if (!was) await send(env, t.assignee_id, `⏰ Через час срок: ${ticketNo(t.id)} · ${t.title}\nСрок: ${fmt(t.due_at)}`, undefined, { ticket_id: t.id, kind: 'reminder' });
  }
  // 2) Просрочено — напоминание раз в 24 часа исполнителю.
  const late = (await env.DB.prepare(`SELECT t.* FROM tickets t WHERE t.status IN ('new','in_progress','blocked') AND t.due_at <= ?`).bind(iso(now)).all()).results || [];
  for (const t of late) {
    const last = await env.DB.prepare(`SELECT MAX(created_at) AS m FROM notifications WHERE ticket_id=? AND kind='overdue' AND status='sent'`).bind(t.id).first();
    if (!last?.m || now - new Date(last.m).getTime() >= 24 * 3600e3 - 60e3) {
      await send(env, t.assignee_id, `⚠️ Просрочено: ${ticketNo(t.id)} · ${t.title}\nСрок был ${fmt(t.due_at)}. Напишите «По ${ticketNo(t.id)} …», что мешает, или отправьте на проверку.`, undefined, { ticket_id: t.id, kind: 'overdue' });
    }
  }
  // 3) Чистка служебного.
  await env.DB.prepare('DELETE FROM processed_updates WHERE created_at < ?').bind(iso(now - 7 * 864e5)).run();
  return { soon: soon.length, late: late.length };
}

export async function reports(env, weekly) {
  const bosses = (await env.DB.prepare("SELECT * FROM users WHERE role IN ('admin','manager')").all()).results || [];
  for (const u of bosses) await send(env, u.tg_id, await reportText(env, u, weekly), undefined, { kind: weekly ? 'weekly' : 'daily' });
  if (env.REPORT_CHAT_ID) await send(env, env.REPORT_CHAT_ID, await reportText(env, { role: 'admin' }, weekly));
  for (const g of await activeGroups(env)) await send(env, g.chat_id, await reportText(env, g.department === 'Руководство' ? { role: 'admin' } : { role: 'manager', department: g.department }, weekly));
}

export async function scheduled(event, env) {
  if (event.cron === '0 13 * * *') return reports(env, false);
  if (event.cron === '10 4 * * MON' || event.cron === '10 4 * * 1') return reports(env, true);
  return hourly(env);
}
