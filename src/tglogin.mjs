// Вход в админку через Telegram: страница просит ссылку t.me/<бот>?start=login_<nonce>,
// админ нажимает Start в боте, бот подтверждает вход, страница (опрос) получает cookie-сессию.
// Сессия привязана к браузеру, который начал вход: ссылку из бота перехватывать бесполезно.
import { iso } from './db.mjs';
import { dirDeskAdmin, dirPerson, deskRole, isDeskAdmin } from './teamdir.mjs';

const LOGIN_TTL = 5 * 60e3, SESSION_TTL = 7 * 24 * 3600e3;
export const LOGIN_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS web_logins (nonce TEXT PRIMARY KEY, poll_hash TEXT NOT NULL, tg_id INTEGER, created_at TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS web_sessions (token_hash TEXT PRIMARY KEY, tg_id INTEGER NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL)`,
];
const rnd = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
export async function sha(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
const emailCol = new WeakSet();
async function schema(env) {
  for (const q of LOGIN_SCHEMA) await env.DB.prepare(q).run();
  // Почта входа через сайт: нужна, чтобы скрывать людей (решение Анатолия 07.12).
  if (!emailCol.has(env.DB)) { await env.DB.prepare('ALTER TABLE web_sessions ADD COLUMN email TEXT').run().catch(() => {}); emailCol.add(env.DB); }
}
const cookieOf = (req, name) => (req.headers.get('cookie') || '').split(/;\s*/).map(c => c.split('=')).find(([k]) => k === name)?.[1] || '';

// Начать вход: nonce для ссылки в бот + секрет опроса, который знает только эта вкладка.
export async function startLogin(env) {
  await schema(env);
  const nonce = rnd(16), poll = rnd(24);
  await env.DB.prepare('DELETE FROM web_logins WHERE created_at < ?').bind(iso(Date.now() - LOGIN_TTL)).run();
  await env.DB.prepare('INSERT INTO web_logins(nonce,poll_hash,created_at) VALUES(?,?,?)').bind(nonce, await sha(poll), iso()).run();
  return { nonce, poll, link: `https://t.me/${env.BOT_USERNAME}?start=login_${nonce}` };
}

// Бот: админ нажал Start по ссылке.
export async function confirmLogin(env, nonce, user) {
  await schema(env);
  if (!user || user.role !== 'admin') return 'not_admin';
  const r = await env.DB.prepare('UPDATE web_logins SET tg_id=? WHERE nonce=? AND tg_id IS NULL AND used=0 AND created_at >= ?')
    .bind(user.tg_id, nonce, iso(Date.now() - LOGIN_TTL)).run();
  return r.meta.changes ? 'ok' : 'expired';
}

// Страница: опрос. Когда бот подтвердил, выдаём сессию (один раз).
export async function pollLogin(env, nonce, poll) {
  await schema(env);
  const row = await env.DB.prepare('SELECT * FROM web_logins WHERE nonce=?').bind(String(nonce || '')).first();
  if (!row || row.used || row.created_at < iso(Date.now() - LOGIN_TTL) || row.poll_hash !== await sha(String(poll || ''))) return { status: 'expired' };
  if (!row.tg_id) return { status: 'wait' };
  const u = await env.DB.prepare('SELECT role FROM users WHERE tg_id=?').bind(row.tg_id).first();
  const da = await dirDeskAdmin(env, row.tg_id);
  if (!(da === undefined ? u?.role === 'admin' : da)) return { status: 'expired' };
  const done = await env.DB.prepare('UPDATE web_logins SET used=1 WHERE nonce=? AND used=0').bind(row.nonce).run();
  if (!done.meta.changes) return { status: 'expired' };
  const token = rnd(32);
  await env.DB.prepare('INSERT INTO web_sessions(token_hash,tg_id,expires_at,created_at) VALUES(?,?,?,?)')
    .bind(await sha(token), row.tg_id, iso(Date.now() + SESSION_TTL), iso()).run();
  return { status: 'ok', cookie: `sd_session=${token}; Path=/desk; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL / 1000}` };
}

// Проверка cookie: сессия жива и человек всё ещё admin в базе бота.
export async function sessionUser(req, env) {
  const token = cookieOf(req, 'sd_session');
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  await schema(env);
  const row = await env.DB.prepare('SELECT s.tg_id, s.email, u.role, u.full_name FROM web_sessions s JOIN users u ON u.tg_id=s.tg_id WHERE s.token_hash=? AND s.expires_at > ?')
    .bind(await sha(token), iso()).first();
  if (!row) return null;
  const da = await dirDeskAdmin(env, row.tg_id); // справочник сайта главнее базы бота
  return (da === undefined ? row.role === 'admin' : da) ? row : null;
}
export async function logout(req, env) {
  const token = cookieOf(req, 'sd_session');
  if (token) { await schema(env); await env.DB.prepare('DELETE FROM web_sessions WHERE token_hash=?').bind(await sha(token)).run(); }
  return 'sd_session=; Path=/desk; HttpOnly; Secure; SameSite=Strict; Max-Age=0';
}

// Вход для тех, кто вошёл на energoexpress.uz и привязал Telegram в EnerGoDoc (сайт: src/desk-pass.mjs,
// KV DATA desk:pass:<sha256(pass)> на 60 с). Пускаем, только если этот Telegram ID — admin в базе бота
// (или указан в ADMIN_TELEGRAM_ID: тогда заводим его как admin, чтобы не ждать /start).
export async function siteLogin(env, pass) {
  if (!env.SITE_DATA || !/^[0-9a-f]{64}$/.test(String(pass || ''))) return { status: 'bad' };
  const key = 'desk:pass:' + await sha(pass);
  const v = await env.SITE_DATA.get(key, 'json').catch(() => null);
  if (!v?.tgId) return { status: 'bad' };
  await env.SITE_DATA.delete(key);
  if (!(Date.now() - (v.at || 0) < 120e3)) return { status: 'bad' };
  const tgId = Number(v.tgId);
  let u = await env.DB.prepare('SELECT role FROM users WHERE tg_id=?').bind(tgId).first();
  const listed = await isDeskAdmin(env, tgId);
  if (!u && listed) {
    const r = deskRole(await dirPerson(env, tgId)) || { department: 'Руководство' };
    await env.DB.prepare("INSERT OR IGNORE INTO users(tg_id,full_name,username,role,department,created_at) VALUES(?,?,?,?,?,?)")
      .bind(tgId, String(v.name || v.email || tgId).slice(0, 60), null, 'admin', r.department, iso()).run();
    u = { role: 'admin' };
  }
  const da = await dirDeskAdmin(env, tgId);
  if (!(da === undefined ? u?.role === 'admin' : da)) return { status: 'not_admin' };
  await schema(env);
  const token = rnd(32);
  await env.DB.prepare('INSERT INTO web_sessions(token_hash,tg_id,expires_at,created_at,email) VALUES(?,?,?,?,?)')
    .bind(await sha(token), tgId, iso(Date.now() + SESSION_TTL), iso(), v.email ? String(v.email).toLowerCase().slice(0, 120) : null).run();
  return { status: 'ok', cookie: `sd_session=${token}; Path=/desk; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_TTL / 1000}` };
}
