import { sessionUser } from './tglogin.mjs';
// API веб-админки /desk/api/*. Вход: Cloudflare Access (почта из ADMIN_EMAILS) или ключ DESK_KEY в заголовке X-Desk-Key.
import { iso, getTicket, createTicket, applyAction, ticketNo } from './db.mjs';
import { send, ticketText } from './bot.mjs';

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

function safeEq(a, b) {
  a = String(a || ''); b = String(b || '');
  if (!a || !b || a.length !== b.length) return false;
  let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}
// Почта из Cloudflare Access принимается только с проверенной подписью (заголовок Cf-Access-Jwt-Assertion).
// Голый заголовок cf-access-authenticated-user-email не доверяем: на workers.dev его может прислать кто угодно.
// Нужны переменные ACCESS_TEAM_DOMAIN (например energo.cloudflareaccess.com) и ACCESS_AUD (Application Audience tag).
const b64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), c => c.charCodeAt(0));
let jwksCache = { at: 0, keys: [] };
async function accessKeys(team, fetchFn) {
  if (Date.now() - jwksCache.at < 3600e3 && jwksCache.keys.length) return jwksCache.keys;
  const r = await fetchFn(`https://${team}/cdn-cgi/access/certs`);
  const j = await r.json();
  jwksCache = { at: Date.now(), keys: j.keys || [] };
  return jwksCache.keys;
}
export async function accessEmail(req, env, fetchFn = fetch) {
  const token = req.headers.get('cf-access-jwt-assertion');
  const team = String(env.ACCESS_TEAM_DOMAIN || '').trim(), aud = String(env.ACCESS_AUD || '').trim();
  if (!token || !team || !aud) return '';
  try {
    const [h, p, sig] = token.split('.');
    const head = JSON.parse(new TextDecoder().decode(b64u(h)));
    const pay = JSON.parse(new TextDecoder().decode(b64u(p)));
    if (head.alg !== 'RS256') return '';
    const jwk = (await accessKeys(team, fetchFn)).find(k => k.kid === head.kid);
    if (!jwk) return '';
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(sig), new TextEncoder().encode(h + '.' + p));
    if (!ok) return '';
    const auds = Array.isArray(pay.aud) ? pay.aud : [pay.aud];
    if (!auds.includes(aud) || pay.iss !== `https://${team}` || !(pay.exp * 1000 > Date.now())) return '';
    return String(pay.email || '').toLowerCase();
  } catch { return ''; }
}
export async function authorized(req, env, fetchFn = fetch) {
  const su = await sessionUser(req, env);
  if (su) return { by: 'tg:' + su.tg_id, tg_id: su.tg_id };
  if (env.DESK_KEY && safeEq(req.headers.get('x-desk-key'), env.DESK_KEY)) return { by: 'key' };
  const allowed = String(env.ADMIN_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
  if (!allowed.length) return null;
  const email = await accessEmail(req, env, fetchFn);
  if (email && allowed.includes(email)) return { by: email };
  return null;
}
async function actor(env) {
  const id = Number(env.ADMIN_TELEGRAM_ID?.split(',')[0]);
  const u = id ? await env.DB.prepare('SELECT * FROM users WHERE tg_id=?').bind(id).first() : null;
  return u || await env.DB.prepare("SELECT * FROM users WHERE role='admin' ORDER BY created_at LIMIT 1").first();
}

export async function handleAdminApi(req, env, path) {
  if (!(await authorized(req, env))) return json({ error: 'Нет доступа' }, 401);
  const m = req.method;
  if (m === 'GET' && path === '/desk/api/state') {
    const tasks = (await env.DB.prepare(`SELECT t.*, a.full_name AS assignee_name, a.department AS assignee_department, u.full_name AS author_name
      FROM tickets t JOIN users a ON a.tg_id=t.assignee_id JOIN users u ON u.tg_id=t.author_id
      WHERE t.status!='closed' OR t.closed_at >= ? ORDER BY t.due_at`).bind(iso(Date.now() - 7 * 864e5)).all()).results || [];
    const people = (await env.DB.prepare('SELECT tg_id, full_name, username, role, department, aliases FROM users ORDER BY role, full_name').all()).results || [];
    const stations = (await env.DB.prepare('SELECT id, devices, power_kw, updated_at FROM stations').all()).results || [];
    stations.sort((a, b) => (parseInt(a.id.replace(/\D+/, '')) || 0) - (parseInt(b.id.replace(/\D+/, '')) || 0));
    return json({ now: iso(), tasks, people, stations });
  }
  let r = path.match(/^\/desk\/api\/tasks\/(\d+)$/);
  if (m === 'GET' && r) {
    const t = await getTicket(env, +r[1]);
    if (!t) return json({ error: 'Не найдено' }, 404);
    const events = (await env.DB.prepare('SELECT e.*, u.full_name FROM events e LEFT JOIN users u ON u.tg_id=e.actor_id WHERE ticket_id=? ORDER BY e.id DESC').bind(t.id).all()).results || [];
    const src = await env.DB.prepare('SELECT source_lang, source_text FROM nl_sources WHERE ticket_id=? ORDER BY id LIMIT 1').bind(t.id).first();
    const notif = (await env.DB.prepare('SELECT kind, status, created_at FROM notifications WHERE ticket_id=? ORDER BY id DESC LIMIT 20').bind(t.id).all()).results || [];
    return json({ task: t, events, source: src, notifications: notif });
  }
  const body = m === 'POST' ? await req.json().catch(() => ({})) : {};
  if (m === 'POST' && path === '/desk/api/tasks') {
    const a = await actor(env);
    if (!a) return json({ error: 'Сначала админ должен написать боту /start' }, 400);
    const title = String(body.title || '').trim().slice(0, 200), description = String(body.description || '').trim().slice(0, 1000);
    const assignee = await env.DB.prepare("SELECT * FROM users WHERE tg_id=? AND role!='pending'").bind(Number(body.assignee_id)).first();
    if (!title || !description || !assignee) return json({ error: 'Нужны название, результат и подтверждённый исполнитель' }, 400);
    const due = new Date(body.due_at); if (isNaN(due)) return json({ error: 'Неверный срок' }, 400);
    const pr = ['P1', 'P2', 'P3'].includes(body.priority) ? body.priority : 'P2';
    const id = await createTicket(env, { title, description, priority: pr, due_at: due.toISOString(), author_id: a.tg_id, assignee_id: assignee.tg_id, station: body.station || null });
    const t = await getTicket(env, id);
    await send(env, t.assignee_id, '🆕 Вам задача (из админки)\n\n' + ticketText(t), { inline_keyboard: [[{ text: '▶️ Взять', callback_data: `t:${id}:take` }]] }, { ticket_id: id, kind: 'assigned' });
    return json({ ok: true, id, no: ticketNo(id) });
  }
  r = path.match(/^\/desk\/api\/tasks\/(\d+)\/action$/);
  if (m === 'POST' && r) {
    const a = await actor(env);
    const res = await applyAction(env, a, +r[1], String(body.action || ''), String(body.detail || '').slice(0, 500));
    return json(res.ok ? { ok: true } : { error: res.error }, res.ok ? 200 : 400);
  }
  r = path.match(/^\/desk\/api\/people\/(\d+)$/);
  if (m === 'POST' && r) {
    const role = ['admin', 'manager', 'employee', 'pending'].includes(body.role) ? body.role : null;
    const dep = body.department ? String(body.department).trim().slice(0, 60) : null;
    const aliases = body.aliases != null ? String(body.aliases).slice(0, 200) : null;
    await env.DB.prepare('UPDATE users SET role=COALESCE(?,role), department=COALESCE(?,department), aliases=COALESCE(?,aliases) WHERE tg_id=?').bind(role, dep, aliases, +r[1]).run();
    if (role && role !== 'pending' && body.notify) await send(env, +r[1], '✅ Доступ к Service Desk открыт. Напишите /help.');
    return json({ ok: true });
  }
  return json({ error: 'Не найдено' }, 404);
}
