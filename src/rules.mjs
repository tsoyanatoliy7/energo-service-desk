// Правила по опросу Виктора (07.12.2026, /app/opros/desk): кто ставит задачи, обязательный срок,
// маршруты типовых задач. Ответы Виктора — в памяти проекта и на сайте.
import { TZ_OFFSET_H } from './nlu.mjs';
import { dirPerson } from './teamdir.mjs';

// Ставят задачи только руководители (admin/director/manager). Виктор и Анатолий — admin (desk_admin в справочнике).
export const BOSS = ['admin', 'director', 'manager'];
export const canSet = u => !!u && BOSS.includes(u.role);
export const SETTER_DENY = 'Ставить задачи через бота могут только руководители и Виктор (решение по опросу Service Desk). Напишите руководителю отдела, он поставит задачу.\n\nСдать работу или сообщить о блокере по своей задаче можно как раньше: «По EG-0042 …».';

// Срок не указан → бот спрашивает. Быстрые варианты (время Ташкента).
export const DUE_CHOICES = [['d0', 'Сегодня 18:00'], ['d1', 'Завтра 18:00'], ['d3', 'Через 3 дня'], ['d7', 'Через неделю']];
export function dueChoice(code, now = Date.now()) {
  const H = 3600e3, local = new Date(now + TZ_OFFSET_H * H);
  const day0 = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const at = (days, hh) => new Date(day0 + days * 864e5 + (hh - TZ_OFFSET_H) * H).toISOString();
  if (code === 'd0') return local.getUTCHours() >= 17 ? at(1, 12) : at(0, 18); // вечером «сегодня» уже поздно — завтра 12:00
  if (code === 'd1') return at(1, 18);
  if (code === 'd3') return at(3, 18);
  if (code === 'd7') return at(7, 18);
  return null;
}

// Типовые задачи → ответственный (опрос, вопрос 11). Имена — как в справочнике сайта.
export const ROUTES = [
  { why: 'станция не работает → сначала Алибек (диагностика), потом Озод назначает исполнителя', then: 'Озод', re: /(станци|energo\s*\d|зарядк|коннектор|пистолет)[\s\S]*(не\s+работа|не\s+заряжа|не\s+запуска|слома|ошибк|авари|оффлайн|offline|не\s+включа)|(не\s+работа|не\s+заряжа|не\s+запуска|слома|авари)[\s\S]*(станци|energo\s*\d|зарядк)/i, names: ['Алибек'] },
  { why: 'жалоба клиента → Асадбек', re: /жалоб|недовол|клиент\s+(пишет|жалует|ругает)|претензи|возврат\s+денег/i, names: ['Асадбек'] },
  { why: 'пост, сторис, макет → Рушана', re: /(?<![а-яё])пост(?![а-яё]*(ав|оян|упи))|сторис|stories|макет|баннер|креатив|рилс|reels|публикаци|инстаграм|instagram/i, names: ['Рушана'] },
  { why: 'акция или рассылка → Виктор', re: /акци[яию]|рассылк|промокод|скидк/i, names: ['Виктор'] },
  { why: 'локация, договор → развитие (Озод)', re: /локаци|договор|аренд|площадк|новая\s+точк/i, names: ['Озод'] },
  { why: 'IT, приложение → Алибек', re: /приложени|\bapp\b|сайт|(?<![а-яё])баг|(?<![a-z])it(?![a-z])|айти|сервер|личн[а-яё]*\s+кабинет/i, names: ['Алибек'] },
];
// Иерархия (Анатолий 07.12): старший ставит младшему, не наоборот. Равные — можно.
// 0 владелец · 1 Виктор (ставит всем, кроме Анатолия) · 2 Сардор и директора · 3 руководители · 4 сотрудники.
export async function rankOf(env, u) {
  if (!u) return 9;
  const p = await dirPerson(env, u.tg_id).catch(() => undefined);
  const name = String(p?.name || u.full_name || '');
  if (p ? p.owner : String(env.ADMIN_TELEGRAM_ID || '').split(',').map(x => x.trim()).includes(String(u.tg_id))) return 0;
  if (/^виктор/i.test(name)) return 1;
  if (/^сардор/i.test(name)) return 2;
  if (p) return p.role === 'head' || p.role === 'director' ? 2 : p.role === 'manager' ? 3 : 4;
  return u.role === 'admin' || u.role === 'director' ? 2 : u.role === 'manager' ? 3 : 4;
}
/** Можно ли author поставить задачу assignee. */
export async function canAssign(env, author, assignee) {
  if (!author || !assignee || author.tg_id === assignee.tg_id) return true;
  return (await rankOf(env, author)) <= (await rankOf(env, assignee));
}
/** Сотруднику чужого отдела задача идёт через руководителя этого отдела (Анатолий 07.12: «Виктор ставит Озоду,
 *  а он принимает или делегирует»). Владелец ставит напрямую. Возвращает руководителя или null. */
export async function viaHead(env, author, assignee, users) {
  if (!author || !assignee || author.tg_id === assignee.tg_id) return null;
  if ((await rankOf(env, author)) === 0) return null;
  if ((await rankOf(env, assignee)) < 4 || assignee.department === author.department) return null;
  const heads = users.filter(x => x.department === assignee.department && x.tg_id !== assignee.tg_id && ['manager', 'director', 'admin'].includes(x.role));
  let best = null, br = 9;
  for (const h of heads) { const r = await rankOf(env, h); if (r < 4 && r < br) { best = h; br = r; } }
  return best && best.tg_id !== author.tg_id ? best : null;
}
const first = s => String(s || '').trim().toLowerCase().split(/\s+/)[0];
/** Кому по правилу. users — кто есть в боте. Возвращает {rule, user|null}. */
export function routeFor(text, users) {
  for (const r of ROUTES) {
    if (!r.re.test(text)) continue;
    const byName = users.find(u => r.names.some(n => first(u.full_name) === n.toLowerCase()));
    const byDept = r.dept && users.filter(u => r.dept.test(u.department)).sort((a, b) => (b.role === 'manager') - (a.role === 'manager'))[0];
    const next = r.then ? users.find(u => first(u.full_name) === r.then.toLowerCase()) || null : null;
    return { rule: r, user: byDept || byName || null, next };
  }
  return null;
}
