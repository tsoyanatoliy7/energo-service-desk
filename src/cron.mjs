// Расписания (Cron в UTC): каждые 15 минут — напоминания; 04:00 UTC (09:00 Ташкент) — утренний отчёт и личные списки (опрос Виктора 07.12);
// понедельник 04:10 UTC (09:10 Ташкент) — недельный отчёт.
import { iso, ticketNo } from './db.mjs';
import { send, reportText, fmt, notifyAssignee } from './bot.mjs';
import { activeGroups } from './groups.mjs';
import { syncDir } from './teamdir.mjs';
import { escalators, isOwner } from './review.mjs';
import { sweepGroups } from './autotask.mjs';
import { morningDigest } from './tech.mjs';
import { sendNetworkDigest } from './netdigest.mjs';
import { runJobs } from './jobs.mjs';
import { timers, dur } from './timers.mjs';

const H = 3600e3;
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
// Рабочее время для напоминаний: 08:00–21:00 по Ташкенту (UTC+5). Ночью бот не будит людей.
export const workHours = now => { const h = new Date(now + 5 * H).getUTCHours(); return h >= 8 && h < 21; };
const lastSent = async (env, id, kind) => (await env.DB.prepare(`SELECT MAX(created_at) AS m FROM notifications WHERE ticket_id=? AND kind=? AND status='sent'`).bind(id, kind).first())?.m;
const withNames = `SELECT t.*, a.full_name AS assignee_name, a.department AS assignee_department, u.full_name AS author_name FROM tickets t JOIN users a ON a.tg_id=t.assignee_id JOIN users u ON u.tg_id=t.author_id`;
// Кому эскалировать: постановщик и руководители отдела исполнителя (кроме самого исполнителя).
async function bosses(env, t) {
  const m = (await env.DB.prepare("SELECT tg_id FROM users WHERE role='manager' AND department=?").bind(t.assignee_department).all()).results || [];
  return [...new Set([t.author_id, ...m.map(x => x.tg_id)])].filter(id => id !== t.assignee_id);
}

// Бот ведёт задачу: доставляет, ждёт, что её возьмут, напоминает и эскалирует.
export async function chase(env, now = Date.now()) {
  const out = { delivered: 0, nudged: 0, escalated: 0, review: 0 };
  // Группы 24/7 (решение Анатолия 07.12: «EnerGo Express» работает круглосуточно): их задачи без ночной тишины.
  const allday = new Set(((await env.DB.prepare('SELECT chat_id FROM tg_groups WHERE allday=1 AND active=1').all().catch(() => null))?.results || []).map(r => String(r.chat_id)));
  const awake = t => workHours(now) || allday.has(String(t.group_id));
  const open = (await env.DB.prepare(`${withNames} WHERE t.status IN ('new','review') AND t.assignee_id<>t.author_id`).all()).results || [];
  for (const t of open) {
    const age = now - new Date(t.status === 'new' ? t.updated_at : t.created_at).getTime(); // после передачи отсчёт заново
    if (t.status === 'new') {
      // 1) Не доставлено (человек не нажал Start) — пробуем снова каждый прогон.
      if (!(await lastSent(env, t.id, 'assigned'))) {
        const r = await notifyAssignee(env, t, null, '🆕 Вам задача', false);
        if (r?.ok && t.author_id) await send(env, t.author_id, `📬 ${ticketNo(t.id)} доставлена: ${esc(t.assignee_name)} открыл(а) бота.`, undefined, { ticket_id: t.id, kind: 'delivered' });
        if (r?.ok) out.delivered++;
        continue;
      }
      if (!awake(t)) continue;
      // 2) Не взял за час — напоминание исполнителю (раз в 2 часа).
      const nl = await lastSent(env, t.id, 'nudge');
      if (age >= H && (!nl || now - new Date(nl).getTime() >= 2 * H - 60e3)) {
        await send(env, t.assignee_id, `⏳ Вы ещё не взяли задачу ${ticketNo(t.id)} · ${esc(t.title)}\nСрок: ${fmt(t.due_at)}. Нажмите «Принял в работу» или напишите, что мешает.`,
          { inline_keyboard: [[{ text: '▶️ Принял в работу', callback_data: `t:${t.id}:take` }]] }, { ticket_id: t.id, kind: 'nudge' });
        out.nudged++;
      }
      // 3) Не взял за 3 часа — эскалация постановщику и руководителю отдела (один раз).
      if (age >= 3 * H && !(await lastSent(env, t.id, 'escalate_new'))) {
        for (const id of await bosses(env, t)) await send(env, id, `🚨 ${esc(t.assignee_name)} не взял(а) задачу ${ticketNo(t.id)} за ${Math.floor(age / H)} ч.\n${esc(t.title)}\nСрок: ${fmt(t.due_at)}. Свяжитесь или переназначьте.`, undefined, { ticket_id: t.id, kind: 'escalate_new' });
        out.escalated++;
      }
    } else if (awake(t)) {
      // 4) Висит на проверке больше 24 часов — напомнить постановщику.
      const since = new Date(t.updated_at).getTime(), rl = await lastSent(env, t.id, 'review_wait');
      if (now - since >= 24 * H && (!rl || now - new Date(rl).getTime() >= 24 * H - 60e3)) {
        await send(env, t.author_id, `📨 ${ticketNo(t.id)} ждёт вашей проверки с ${fmt(t.updated_at)}: ${esc(t.title)}`,
          { inline_keyboard: [[{ text: '✔️ Принять', callback_data: `t:${t.id}:accept` }, { text: '↩️ Вернуть', callback_data: `t:${t.id}:return` }]] }, { ticket_id: t.id, kind: 'review_wait' });
        out.review++;
      }
      // 4а) Постановщик не принял за 48 часов — эскалация Виктору и Сардору (решение Анатолия 07.12), один раз.
      //     Задачи, которые ставил владелец, проверяет он сам — без эскалации.
      if (now - since >= 48 * H && !(await lastSent(env, t.id, 'escalate_review')) && !(await isOwner(env, t.author_id))) {
        const to = (await escalators(env)).filter(v => v !== t.author_id && v !== t.assignee_id);
        for (const v of to) await send(env, v, `🚨 ${ticketNo(t.id)} ждёт приёмки у ${esc(t.author_name)} с ${fmt(t.updated_at)}: ${esc(t.title)}\nИсполнитель: ${esc(t.assignee_name)}. Примите сами или напомните постановщику.`,
          { inline_keyboard: [[{ text: '✔️ Принять', callback_data: `t:${t.id}:accept` }, { text: '↩️ Вернуть', callback_data: `t:${t.id}:return` }]] }, { ticket_id: t.id, kind: 'escalate_review' });
        if (to.length) out.escalated++;
      }
    }
  }
  // 5) Просрочено — один раз сообщить постановщику и руководителю отдела.
  {
    const late = (await env.DB.prepare(`${withNames} WHERE t.status IN ('new','in_progress','blocked') AND t.due_at <= ?`).bind(iso(now)).all()).results || [];
    for (const t of late) {
      if (!awake(t) || await lastSent(env, t.id, 'escalate_late')) continue;
      const to = (await bosses(env, t)).filter(id => id !== t.assignee_id);
      for (const id of to) await send(env, id, `🚨 Просрочена ${ticketNo(t.id)} · ${esc(t.title)}\nИсполнитель: ${esc(t.assignee_name)}, срок был ${fmt(t.due_at)}${t.status === 'blocked' && t.block_reason ? `\nБлокер: ${esc(t.block_reason)}` : ''}`, undefined, { ticket_id: t.id, kind: 'escalate_late' });
      if (to.length) out.escalated++;
    }
  }
  return out;
}

export async function hourly(env, now = Date.now()) {
  await syncDir(env).catch(e => console.error('teamdir', e?.message || e)); // роли и отделы из справочника сайта
  const chased = await chase(env, now);
  const swept = await sweepGroups(env, { send, notifyAssignee, fmt }, now).catch(e => (console.error('sweep', e?.message || e), null));
  const alldaySet = new Set(((await env.DB.prepare('SELECT chat_id FROM tg_groups WHERE allday=1 AND active=1').all().catch(() => null))?.results || []).map(r => String(r.chat_id)));
  // 1) За час до срока — одно напоминание.
  const soon = (await env.DB.prepare(`SELECT t.* FROM tickets t WHERE t.status IN ('new','in_progress','blocked') AND t.due_at > ? AND t.due_at <= ?`)
    .bind(iso(now), iso(now + 3600e3)).all()).results || [];
  for (const t of soon) {
    const was = await env.DB.prepare(`SELECT 1 FROM notifications WHERE ticket_id=? AND kind='reminder' AND status='sent'`).bind(t.id).first();
    if (!was) await send(env, t.assignee_id, `⏰ Через час срок: ${ticketNo(t.id)} · ${esc(t.title)}\nСрок: ${fmt(t.due_at)}`, undefined, { ticket_id: t.id, kind: 'reminder' });
  }
  // 2) Просрочено — напоминание раз в 24 часа исполнителю.
  const late = (await env.DB.prepare(`SELECT t.* FROM tickets t WHERE t.status IN ('new','in_progress','blocked') AND t.due_at <= ?`).bind(iso(now)).all()).results || [];
  for (const t of late) {
    const last = await env.DB.prepare(`SELECT MAX(created_at) AS m FROM notifications WHERE ticket_id=? AND kind='overdue' AND status='sent'`).bind(t.id).first();
    if ((workHours(now) || alldaySet.has(String(t.group_id))) && (!last?.m || now - new Date(last.m).getTime() >= 24 * 3600e3 - 60e3)) {
      await send(env, t.assignee_id, `⚠️ Просрочено: ${ticketNo(t.id)} · ${esc(t.title)}\nСрок был ${fmt(t.due_at)}. Напишите причину: «По ${ticketNo(t.id)} причина: …». Без причины сдать просроченную задачу нельзя.`, undefined, { ticket_id: t.id, kind: 'overdue' });
    }
  }
  // 3) Чистка служебного.
  await env.DB.prepare('DELETE FROM processed_updates WHERE created_at < ?').bind(iso(now - 7 * 864e5)).run();
  return { soon: soon.length, late: late.length, swept, ...chased };
}

export async function reports(env, weekly) {
  const bosses = (await env.DB.prepare("SELECT * FROM users WHERE role IN ('admin','director','manager')").all()).results || [];
  for (const u of bosses) await send(env, u.tg_id, await reportText(env, u, weekly), undefined, { kind: weekly ? 'weekly' : 'daily' });
  if (env.REPORT_CHAT_ID) await send(env, env.REPORT_CHAT_ID, await reportText(env, { role: 'admin' }, weekly));
  for (const g of (await activeGroups(env)).filter(g => !g.allday)) await send(env, g.chat_id, await reportText(env, g.department === 'Руководство' ? { role: 'admin' } : { role: 'manager', department: g.department }, weekly));
  if (!weekly) await personal(env);
  await morningDigest(env, { send }, weekly).catch(e => console.error('tech digest', e?.stack || e));
}

// Утром каждому — его открытые задачи (опрос Виктора 07.12). Нет задач — не пишем.
export async function personal(env, now = Date.now()) {
  const rows = (await env.DB.prepare(`${withNames} WHERE t.status IN ('new','in_progress','blocked','review') ORDER BY t.due_at`).all()).results || [];
  const by = new Map();
  for (const t of rows) { if (!by.has(t.assignee_id)) by.set(t.assignee_id, []); by.get(t.assignee_id).push(t); }
  const RU = { new: 'не взята', in_progress: 'в работе', blocked: 'блокер', review: 'на проверке' };
  for (const [id, list] of by) {
    const lines = list.map(t => `${new Date(t.due_at).getTime() < now && t.status !== 'review' ? '⚠️' : '•'} ${ticketNo(t.id)} · ${esc(t.title)} · ${RU[t.status]} · до ${fmt(t.due_at)} · ⏱ ${dur(timers(t, now)?.total)}`);
    const late = lines.some(l => l.startsWith('⚠️'));
    await send(env, id, `☀️ Доброе утро! Ваши задачи (${list.length}):\n${lines.join('\n')}${late ? '\n\n⚠️ Просрочено: напишите причину «По EG-… причина: …» или сдайте результат.' : ''}`, undefined, { kind: 'personal' });
  }
  return by.size;
}

export async function scheduled(event, env) {
  if (event.cron === '0 13 * * *') return morningDigest(env, { send }, false, Date.now(), true); // вечерняя сводка Energo-Tech 18:00 (16.12)
  if (event.cron === '0 4 * * *') {
    // Сводка состояния сети — только в группу EnerGo Express (NET_DIGEST_CHAT), решение Анатолия 18.12.
    await sendNetworkDigest(env, { send }).catch(e => console.error('net digest', e?.stack || e));
    return reports(env, false);
  }
  if (event.cron === '10 4 * * MON' || event.cron === '10 4 * * 1') return reports(env, true);
  await runJobs(env, { send, fmt }).catch(e => console.error('jobs', e?.stack || e)); // поручения со временем (not_before) — и без входящих запросов
  return hourly(env);
}
