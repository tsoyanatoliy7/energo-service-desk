import { sessionUser } from './tglogin.mjs';
import { hideRe, mentions, redactResponse, hiddenForViewer } from './hidden.mjs';
// API веб-админки /desk/api/*. Вход: Cloudflare Access (почта из ADMIN_EMAILS) или ключ DESK_KEY в заголовке X-Desk-Key.
import { iso, getTicket, createTicket, applyAction, ticketNo } from './db.mjs';
import { send, ticketText, notifyAssignee, notifyAfterAction } from './bot.mjs';

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

function safeEq(a, b) {
  a = String(a || ''); b = String(b || '');
  if (!a || !b || a.length !== b.length) return false;
  let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}
// Решение Анатолия 07.12: вход в админку только через Telegram (подтверждение в @EnerGosdbot, роль admin).
// Cloudflare Access больше не используется. DESK_KEY — аварийный вход, на боевом не задан.
export async function authorized(req, env) {
  if (env.DESK_KEY && safeEq(req.headers.get('x-desk-key'), env.DESK_KEY)) return { by: 'key' };
  const su = await sessionUser(req, env);
  if (su) return { by: 'tg:' + su.tg_id, tg_id: su.tg_id, ...(su.email ? { email: su.email } : {}) };
  return null;
}
// Кто действует в админке: вошедший через Telegram; по ключу DESK_KEY — первый админ.
async function actor(env, auth) {
  const id = auth?.tg_id || Number(env.ADMIN_TELEGRAM_ID?.split(',')[0]);
  const u = id ? await env.DB.prepare('SELECT * FROM users WHERE tg_id=?').bind(id).first() : null;
  return u || await env.DB.prepare("SELECT * FROM users WHERE role='admin' ORDER BY created_at LIMIT 1").first();
}

// Скрытые люди (решение Анатолия 07.12): кто скрывает, тот не видит людей, задач и истории с их упоминанием,
// а весь ответ дополнительно вычищается (redactResponse).
export async function handleAdminApi(req, env, path) {
  const auth = await authorized(req, env);
  if (!auth) return json({ error: 'Нет доступа', site: env.SITE_PASS === 'on' }, 401);
  const hide = hideRe(await hiddenForViewer(env, { email: auth.email, tgId: auth.tg_id }));
  if (!hide) return adminApi(req, env, path, auth, null);
  return redactResponse(await adminApi(req, env, path, auth, hide), hide);
}
async function adminApi(req, env, path, auth, hide) {
  const m = req.method;
  if (m === 'GET' && path === '/desk/api/state') {
    const tasks = (await env.DB.prepare(`SELECT t.*, a.full_name AS assignee_name, a.department AS assignee_department, u.full_name AS author_name
      FROM tickets t JOIN users a ON a.tg_id=t.assignee_id JOIN users u ON u.tg_id=t.author_id
      WHERE t.status!='closed' OR t.closed_at >= ? ORDER BY t.due_at`).bind(iso(Date.now() - 7 * 864e5)).all()).results || [];
    const people = (await env.DB.prepare('SELECT tg_id, full_name, username, role, department, aliases FROM users ORDER BY role, full_name').all()).results || [];
    const stations = (await env.DB.prepare('SELECT id, devices, power_kw, updated_at FROM stations').all()).results || [];
    stations.sort((a, b) => (parseInt(a.id.replace(/\D+/, '')) || 0) - (parseInt(b.id.replace(/\D+/, '')) || 0));
    if (hide) {
      const bad = new Set(people.filter(p => mentions(p, hide)).map(p => p.tg_id));
      const ev = (await env.DB.prepare('SELECT ticket_id, detail FROM events').all()).results || [];
      const evBad = new Set(ev.filter(e => mentions(e.detail, hide)).map(e => e.ticket_id));
      return json({ now: iso(), tasks: tasks.filter(t => !bad.has(t.assignee_id) && !bad.has(t.author_id) && !evBad.has(t.id) && !mentions(t, hide)), people: people.filter(p => !bad.has(p.tg_id)), stations });
    }
    return json({ now: iso(), tasks, people, stations });
  }
  if (m === 'GET' && path === '/desk/api/kb') {
    const { KB, KB_VER, searchKb } = await import('./kb.mjs').then(async k => ({ ...k, ...(await import('./kb-data.mjs')) }));
    const q = new URL(req.url).searchParams.get('q');
    return json({ ver: KB_VER, articles: q ? searchKb(q, 10) : KB });
  }
  if (m === 'GET' && path === '/desk/api/station-status') {
    const { techSummary } = await import('./tech.mjs');
    return json(await techSummary(env, Math.min(+new URL(req.url).searchParams.get('days') || 7, 90)));
  }
  let r = path.match(/^\/desk\/api\/tasks\/(\d+)$/);
  if (m === 'GET' && r) {
    const t = await getTicket(env, +r[1]);
    if (!t) return json({ error: 'Не найдено' }, 404);
    const events = (await env.DB.prepare('SELECT e.*, u.full_name FROM events e LEFT JOIN users u ON u.tg_id=e.actor_id WHERE ticket_id=? ORDER BY e.id DESC').bind(t.id).all()).results || [];
    const src = await env.DB.prepare('SELECT source_lang, source_text FROM nl_sources WHERE ticket_id=? ORDER BY id LIMIT 1').bind(t.id).first();
    const notif = (await env.DB.prepare('SELECT kind, status, created_at FROM notifications WHERE ticket_id=? ORDER BY id DESC LIMIT 20').bind(t.id).all()).results || [];
    if (hide && mentions({ t, events, src }, hide)) return json({ error: 'Не найдено' }, 404);
    return json({ task: t, events, source: src, notifications: notif });
  }
  const body = m === 'POST' ? await req.json().catch(() => ({})) : {};
  if (m === 'POST' && path === '/desk/api/tasks') {
    const a = await actor(env, auth);
    if (!a) return json({ error: 'Сначала админ должен написать боту /start' }, 400);
    const title = String(body.title || '').trim().slice(0, 200), description = String(body.description || '').trim().slice(0, 1000);
    const assignee = await env.DB.prepare("SELECT * FROM users WHERE tg_id=? AND role!='pending'").bind(Number(body.assignee_id)).first();
    if (!title || !description || !assignee || (hide && mentions(assignee, hide))) return json({ error: 'Нужны название, результат и подтверждённый исполнитель' }, 400);
    const due = new Date(body.due_at); if (isNaN(due)) return json({ error: 'Неверный срок' }, 400);
    const pr = ['P1', 'P2', 'P3'].includes(body.priority) ? body.priority : 'P2';
    const id = await createTicket(env, { title, description, priority: pr, due_at: due.toISOString(), author_id: a.tg_id, assignee_id: assignee.tg_id, station: body.station || null });
    const t = await getTicket(env, id);
    await notifyAssignee(env, t, null, '🆕 Вам задача (из админки)');
    return json({ ok: true, id, no: ticketNo(id) });
  }
  r = path.match(/^\/desk\/api\/tasks\/(\d+)\/action$/);
  if (m === 'POST' && r) {
    const a = await actor(env, auth);
    if (hide && mentions(await getTicket(env, +r[1]), hide)) return json({ error: 'Не найдено' }, 404);
    const act = String(body.action || '');
    const res = await applyAction(env, a, +r[1], act, String(body.detail || '').slice(0, 500));
    if (res.ok) await notifyAfterAction(env, res.ticket, a, act);
    return json(res.ok ? { ok: true } : { error: res.error }, res.ok ? 200 : 400);
  }
  r = path.match(/^\/desk\/api\/people\/(\d+)$/);
  if (m === 'POST' && r) {
    if (hide && mentions(await env.DB.prepare('SELECT * FROM users WHERE tg_id=?').bind(+r[1]).first(), hide)) return json({ error: 'Не найдено' }, 404);
    const role = ['admin', 'director', 'manager', 'employee', 'pending'].includes(body.role) ? body.role : null;
    const dep = body.department ? String(body.department).trim().slice(0, 60) : null;
    const aliases = body.aliases != null ? String(body.aliases).slice(0, 200) : null;
    await env.DB.prepare('UPDATE users SET role=COALESCE(?,role), department=COALESCE(?,department), aliases=COALESCE(?,aliases) WHERE tg_id=?').bind(role, dep, aliases, +r[1]).run();
    if (role && role !== 'pending' && body.notify) await send(env, +r[1], '✅ Доступ к Service Desk открыт. Напишите /help.');
    return json({ ok: true });
  }
  return json({ error: 'Не найдено' }, 404);
}
