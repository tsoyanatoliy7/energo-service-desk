// Единый справочник людей и прав — сайт energoexpress.uz («Команда и доступ», план Анатолия 07.12.2026).
// Снимок в KV сайта (у нас SITE_DATA) по ключу team:dir:
//   {at, people:[{email, name, dept, title, role: head|director|manager|employee|guest, owner, tg, tgName, admin, desk_admin, docs}]}
// Service Desk берёт отсюда роль, отдел и админов по Telegram ID. Нет снимка — запасной вариант: ADMIN_TELEGRAM_ID и ROSTER.
const DEPT = { 'Продукт и IT': 'Продукт/IT', 'Внешние': 'Общее' };
const DIR_TTL = 5 * 60e3;
let cache = null, cacheAt = 0;
export const resetDirCache = () => { cache = null; cacheAt = 0; };

export async function readDir(env) {
  if (cache !== null && Date.now() - cacheAt < DIR_TTL) return cache;
  const d = env.SITE_DATA ? await env.SITE_DATA.get('team:dir', 'json').catch(() => null) : null;
  // Без хотя бы одного desk_admin снимок не считаем рабочим: иначе можно запереть всех.
  cache = d && Array.isArray(d.people) && d.people.some(p => p.desk_admin && p.tg) ? d : false;
  cacheAt = Date.now();
  return cache;
}

/** Роль и отдел в Service Desk по справочнику: {role, department, name, email} или null (нет снимка или человека). */
export function deskRole(p) {
  if (!p) return null;
  const role = p.desk_admin ? 'admin' : (p.role === 'head' || p.role === 'director') ? 'director' : p.role === 'manager' ? 'manager' : 'employee';
  return { role, department: DEPT[p.dept] || p.dept || 'Общее', name: p.name || p.tgName || '', email: p.email || '' };
}
export async function dirPerson(env, tgId) {
  const d = await readDir(env);
  if (!d) return undefined; // снимка нет
  return d.people.find(p => p.tg && String(p.tg) === String(tgId)) || null;
}
/** Есть ли у человека право на админку /desk. undefined — снимка нет, решайте по-старому. */
export async function dirDeskAdmin(env, tgId) {
  const p = await dirPerson(env, tgId);
  return p === undefined ? undefined : !!p?.desk_admin;
}

/** Синхронизация (cron): роли и отделы людей из справочника; админы без desk_admin понижаются; сессии /desk тех, кого нет, закрываются. */
export async function syncDir(env) {
  const d = await readDir(env);
  if (!d) return { skipped: true };
  let changed = 0;
  const byTg = new Map(d.people.filter(p => p.tg).map(p => [String(p.tg), p]));
  const users = (await env.DB.prepare('SELECT tg_id, role, department, full_name FROM users').all()).results || [];
  for (const u of users) {
    const p = byTg.get(String(u.tg_id));
    if (p) {
      const r = deskRole(p);
      if (r.role !== u.role || r.department !== u.department) { await env.DB.prepare('UPDATE users SET role=?, department=? WHERE tg_id=?').bind(r.role, r.department, u.tg_id).run(); changed++; }
      if (p.name && p.name !== u.full_name) await env.DB.prepare('UPDATE users SET full_name=? WHERE tg_id=?').bind(String(p.name).slice(0, 80), u.tg_id).run(); // имя как в справочнике
    } else if (u.role === 'admin') {
      // Админ бота, которого нет в справочнике: доступ к админке только через сайт — понижаем до сотрудника.
      await env.DB.prepare("UPDATE users SET role='employee' WHERE tg_id=?").bind(u.tg_id).run(); changed++;
    }
  }
  // Сессии /desk: только люди с desk_admin в справочнике.
  const admins = [...byTg.values()].filter(p => p.desk_admin).map(p => Number(p.tg));
  if (admins.length) await env.DB.prepare(`DELETE FROM web_sessions WHERE tg_id NOT IN (${admins.map(() => '?').join(',')})`).bind(...admins).run().catch(() => {});
  return { changed };
}

/** Админ Service Desk: по справочнику сайта (desk_admin), без снимка — по ADMIN_TELEGRAM_ID. */
export async function isDeskAdmin(env, tgId) {
  const da = await dirDeskAdmin(env, tgId);
  if (da !== undefined) return da;
  return String(env.ADMIN_TELEGRAM_ID || '').split(',').map(s => s.trim()).includes(String(tgId));
}

/** Белый список (Анатолий 09.12): сотрудник = есть в справочнике сайта energoexpress.uz с привязанным Telegram.
 *  Без снимка справочника: true (решаем по-старому, через подтверждение доступа). */
export async function isStaff(env, tgId) {
  const p = await dirPerson(env, tgId);
  if (p === undefined || p) return true;
  // Уже подтверждённые в боте сотрудники (до белого списка) остаются, пока их не привяжут на сайте; новых — только через сайт.
  const u = await env.DB.prepare("SELECT role FROM users WHERE tg_id=? AND role!='pending'").bind(tgId).first().catch(() => null);
  return !!u;
}
