// Trello → Service Desk (Анатолий 14.12.2026: «всё, что касается задач Trello, привязать к боту и информировать тех, кого тегнули»).
// Источник: сайт energoexpress.uz раз в 10 минут читает доску Trello и кладёт ленту комментариев и «добавил в карточку»
// в свой KV (у нас SITE_DATA) по ключу trello:acts. Ключей Trello у бота нет и не нужно: читаем то, что уже собрал сайт.
// Бот лично пишет тем, кого:
//   • тегнули в комментарии (@username) — «упомянул вас»;
//   • тегнули с просьбой согласовать («Прошу согласовать @…») — «просит согласовать»;
//   • добавили в карточку.
// Ответ человека в той же карточке (любой его комментарий после упоминания) закрывает упоминание: напоминаний больше нет.
// Его «Согласовано» — бот сообщает тому, кто просил. Не ответил за 24 часа — одно напоминание (08–21), утром — в личном списке.
// В группы бот про Trello не пишет (v10.4: в группах молчит). В Trello бот ничего не пишет (у сайта ключ только на чтение).
import { iso } from './db.mjs';
import { readDir } from './teamdir.mjs';

const H = 3600e3, DAY = 24 * H, LIVE_DAYS = 14, OWNER = 'Анатолий';
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

// Люди Trello (доска «EnerGo Развитие сети», 14.12.2026) → человек EnerGo. tg — если известен; иначе ищем по имени
// в справочнике сайта («Команда и доступ») и в базе бота.
// «Kazakstan Advising» — второй аккаунт Виктора (Анатолий 14.12).
export const TRELLO_PEOPLE = {
  anatoliytsoy1: { name: 'Анатолий', tg: 465302552 },
  victormamedov: { name: 'Виктор', tg: 6928486981 },
  kazakstanadvising: { name: 'Виктор', tg: 6928486981 },
  asadbek74: { name: 'Асадбек', tg: 7702968528 },
  user77346307: { name: 'Озод', tg: 785373094 }, // в Trello «Озодбек»
  user24527213: { name: 'Тимран' },
  natigmamedov: { name: 'Натиг' },
  user56672265: { name: 'Сардор' },
};
export const TRELLO_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS trello_pings (id INTEGER PRIMARY KEY AUTOINCREMENT, action_id TEXT NOT NULL, to_user TEXT NOT NULL, to_tg INTEGER,
    kind TEXT NOT NULL, card_id TEXT NOT NULL, card_name TEXT, card_url TEXT, list TEXT, from_user TEXT, from_name TEXT, text TEXT,
    created_at TEXT NOT NULL, sent_at TEXT, reminded_at TEXT, answered_at TEXT, answer TEXT, UNIQUE(action_id, to_user))`,
  `CREATE INDEX IF NOT EXISTS ix_trello_card ON trello_pings (card_id, to_user)`,
];

// «Согласовано» (как на сайте, tasks.mjs APPROVED): не «не согласовано»; \b в JS с кириллицей не работает.
export const APPROVED = t => /(^|[^а-яёa-z])согласов(ано|ал|ала|ываю|аю)(?![а-яё])/i.test(t) && !/не\s+согласов/i.test(t);
const who = u => TRELLO_PEOPLE[String(u || '').toLowerCase()] || null;
const key = u => who(u)?.name || '';
const nameOf = by => who(by?.username)?.name || by?.name || 'Кто-то';
// @username → @Имя, чтобы в Telegram было понятно, о ком речь.
const humanize = t => String(t || '').replace(/@([a-z0-9_]+)/gi, (m, u) => who(u) ? '@' + who(u).name : m);
export const mentionsOf = t => [...new Set([...String(t || '').matchAll(/@([a-z0-9_]+)/gi)].map(m => m[1].toLowerCase()))].filter(u => who(u));

/** Telegram ID человека: из таблицы, затем по имени в справочнике сайта, затем в базе бота. */
export async function tgOf(env, username) {
  const p = who(username);
  if (!p) return null;
  if (p.tg) return p.tg;
  const dir = await readDir(env).catch(() => false);
  const low = p.name.toLowerCase();
  const d = dir && dir.people.find(x => x.tg && String(x.name || '').toLowerCase().startsWith(low));
  if (d) return Number(d.tg);
  // lower() в SQLite не знает кириллицу — сравниваем в JS.
  const us = (await env.DB.prepare("SELECT tg_id, full_name FROM users WHERE role!='pending'").all().catch(() => null))?.results || [];
  const u = us.find(x => String(x.full_name || '').toLowerCase().startsWith(low));
  return u ? Number(u.tg_id) : null;
}

const KIND = { approve: '✍️ <b>Trello: просят согласовать</b>', mention: '💬 <b>Trello: вас упомянули</b>', member: '👤 <b>Trello: вас добавили в карточку</b>' };
export function pingText(p) {
  const head = KIND[p.kind] || KIND.mention;
  const verb = p.kind === 'approve' ? 'просит вас согласовать карточку' : p.kind === 'member' ? 'добавил(а) вас в карточку' : 'упомянул(а) вас в карточке';
  const quote = p.text ? `\n\n«${esc(humanize(p.text).slice(0, 700))}»` : '';
  const tail = p.kind === 'member' ? '' : '\n\nОтветьте в карточке Trello: бот увидит ответ и не будет напоминать.';
  return `${head}\n${esc(p.from_name)} ${verb} «${esc(p.card_name)}»${p.list ? ` (список «${esc(p.list)}»)` : ''}${quote}${tail}`;
}
const button = p => p.card_url ? { inline_keyboard: [[{ text: 'Открыть карточку в Trello', url: p.card_url }]] } : undefined;
const known = async (env, tgId) => !!tgId && !!(await env.DB.prepare('SELECT 1 FROM users WHERE tg_id=?').bind(tgId).first().catch(() => null));
const getS = async (env, k) => (await env.DB.prepare('SELECT v FROM bot_settings WHERE k=?').bind(k).first().catch(() => null))?.v || null;
const setS = (env, k, v) => env.DB.prepare('INSERT INTO bot_settings(k,v,at) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, at=excluded.at').bind(k, v, iso()).run();

/** Разобрать ленту: завести упоминания, закрыть отвеченные. Возвращает {added, answered, approved:[…]} — кому сообщить о «Согласовано». */
export async function ingest(env, acts, since = '') {
  const out = { added: 0, answered: 0, approved: [] };
  for (const a of [...acts].filter(a => a?.id && a.date > since).sort((x, y) => x.date.localeCompare(y.date))) {
    const author = key(a.by?.username);
    const base = { card_id: a.card.id, card_name: a.card.name, card_url: a.card.url || '', list: a.list || '', from_user: author || a.by?.username || '', from_name: nameOf(a.by), created_at: a.date };
    if (a.type === 'addMemberToCard') {
      const m = key(a.member?.username);
      if (m && m !== author) out.added += await add(env, a, m, a.member.username, 'member', base);
      continue;
    }
    // Комментарий автора закрывает его открытые упоминания по этой карточке.
    if (author) {
      const open = (await env.DB.prepare("SELECT * FROM trello_pings WHERE card_id=? AND to_user=? AND answered_at IS NULL AND kind!='member' AND created_at < ?").bind(a.card.id, author, a.date).all()).results || [];
      if (open.length) {
        const ok = APPROVED(a.text);
        await env.DB.prepare("UPDATE trello_pings SET answered_at=?, answer=? WHERE card_id=? AND to_user=? AND answered_at IS NULL AND kind!='member' AND created_at < ?")
          .bind(a.date, ok ? 'approved' : 'comment', a.card.id, author, a.date).run();
        out.answered += open.length;
        if (ok) for (const p of open.filter(p => p.kind === 'approve' && p.from_user && p.from_user !== author)) out.approved.push({ ...p, by: author, at: a.date });
      }
      // Анатолий — последний согласующий (07.12): его «Согласовано» решает карточку, остальных больше не дёргаем.
      if (author === OWNER && APPROVED(a.text)) {
        const r = await env.DB.prepare("UPDATE trello_pings SET answered_at=?, answer='owner_approved' WHERE card_id=? AND kind='approve' AND answered_at IS NULL AND created_at < ?").bind(a.date, a.card.id, a.date).run();
        out.answered += r.meta.changes || 0;
      }
    }
    const asks = /согласов/i.test(a.text || '') && !APPROVED(a.text || '');
    for (const u of mentionsOf(a.text)) {
      const m = key(u);
      if (m && m !== author) out.added += await add(env, a, m, u, asks ? 'approve' : 'mention', { ...base, text: a.text });
    }
  }
  return out;
}
async function add(env, a, to, username, kind, b) {
  const r = await env.DB.prepare(`INSERT OR IGNORE INTO trello_pings(action_id,to_user,to_tg,kind,card_id,card_name,card_url,list,from_user,from_name,text,created_at,answered_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(a.id, to, await tgOf(env, username), kind, b.card_id, b.card_name, b.card_url, b.list, b.from_user, b.from_name, b.text || '', b.created_at,
    kind === 'member' ? b.created_at : null).run();
  return r.meta.changes ? 1 : 0;
}

/** Каждые 5 минут (cron): новое из ленты сайта → личные сообщения, повторная доставка, напоминание через 24 часа. */
export async function trelloSweep(env, { send, workHours }, now = Date.now()) {
  if (!env.SITE_DATA || env.TRELLO_PINGS === 'off') return { skipped: true };
  const feed = await env.SITE_DATA.get('trello:acts', 'json').catch(() => null);
  if (!feed?.acts) return { skipped: true };
  const cursor = await getS(env, 'trello_cursor');
  // Первый запуск: берём последние 14 дней, но шлём одной сводкой на человека (а не десятками сообщений).
  const first = !cursor;
  const since = cursor || iso(now - LIVE_DAYS * DAY);
  const r = await ingest(env, feed.acts, since);
  const newest = feed.acts.reduce((m, a) => a.date > m ? a.date : m, since);
  await setS(env, 'trello_cursor', newest);
  // Пересчитать Telegram тем, у кого его не было (человек мог привязаться позже).
  for (const p of (await env.DB.prepare('SELECT DISTINCT to_user FROM trello_pings WHERE to_tg IS NULL AND sent_at IS NULL').all()).results || []) {
    const u = Object.keys(TRELLO_PEOPLE).find(k => TRELLO_PEOPLE[k].name === p.to_user);
    const t = u && await tgOf(env, u);
    if (t) await env.DB.prepare('UPDATE trello_pings SET to_tg=? WHERE to_user=? AND to_tg IS NULL').bind(t, p.to_user).run();
  }
  const fresh = iso(now - LIVE_DAYS * DAY);
  const out = { ...r, sent: 0, reminded: 0, digests: 0, approved: r.approved.length };
  if (first) {
    out.digests = await backlog(env, send, fresh, now);
  } else {
    // Ещё не доставлено (в т.ч. человек нажал Start только сейчас). Отвеченное до доставки не шлём.
    const todo = (await env.DB.prepare("SELECT * FROM trello_pings WHERE sent_at IS NULL AND to_tg IS NOT NULL AND (answered_at IS NULL OR kind='member') AND created_at >= ? ORDER BY created_at").bind(fresh).all()).results || [];
    for (const p of todo) {
      if (!(await known(env, p.to_tg))) continue;
      const s = await send(env, p.to_tg, pingText(p), button(p), { kind: 'trello' });
      if (s?.ok) { await env.DB.prepare('UPDATE trello_pings SET sent_at=? WHERE id=?').bind(iso(now), p.id).run(); out.sent++; }
    }
    // «Согласовано» — тому, кто просил.
    const seen = new Set();
    for (const p of r.approved.filter(p => !seen.has(p.from_user + p.card_id) && seen.add(p.from_user + p.card_id))) {
      const to = await tgOf(env, Object.keys(TRELLO_PEOPLE).find(k => TRELLO_PEOPLE[k].name === p.from_user));
      if (to && await known(env, to)) await send(env, to, `✅ <b>Trello: согласовано</b>\n${esc(p.by)} согласовал(а) «${esc(p.card_name)}».`, button(p), { kind: 'trello' });
    }
  }
  // Не ответил за 24 часа после сообщения — одно напоминание, только в рабочее время.
  if (workHours(now)) {
    const late = (await env.DB.prepare("SELECT * FROM trello_pings WHERE kind!='member' AND sent_at IS NOT NULL AND answered_at IS NULL AND reminded_at IS NULL AND sent_at <= ? AND created_at >= ?")
      .bind(iso(now - DAY), fresh).all()).results || [];
    for (const p of late) {
      const s = await send(env, p.to_tg, `⏳ <b>Напоминание: в Trello ждут вашего ответа</b>\n${esc(p.from_name)} ${p.kind === 'approve' ? 'просит согласовать' : 'ждёт ответа по'} «${esc(p.card_name)}» с ${fmtDay(p.created_at)}.`, button(p), { kind: 'trello_remind' });
      if (s?.ok) { await env.DB.prepare('UPDATE trello_pings SET reminded_at=? WHERE id=?').bind(iso(now), p.id).run(); out.reminded++; }
    }
  }
  return out;
}
const fmtDay = s => { const d = new Date(Date.parse(s) + 5 * H); return `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}`; };

/** Открытое по Trello на человека: строки для сводки. */
export async function openFor(env, tgId, now = Date.now()) {
  return (await env.DB.prepare("SELECT * FROM trello_pings WHERE to_tg=? AND kind!='member' AND answered_at IS NULL AND created_at >= ? ORDER BY created_at").bind(tgId, iso(now - LIVE_DAYS * DAY)).all()).results || [];
}
const line = p => `• «${esc(p.card_name)}» — ${esc(p.from_name)} ${p.kind === 'approve' ? 'просит согласовать' : 'упомянул(а) вас'} (${fmtDay(p.created_at)})`;
async function backlog(env, send, fresh, now) {
  const ids = (await env.DB.prepare("SELECT DISTINCT to_tg FROM trello_pings WHERE to_tg IS NOT NULL AND kind!='member' AND answered_at IS NULL AND created_at >= ?").bind(fresh).all()).results || [];
  let n = 0;
  for (const { to_tg } of ids) {
    if (!(await known(env, to_tg))) continue;
    const list = await openFor(env, to_tg, now);
    if (!list.length) continue;
    const s = await send(env, to_tg, `📋 <b>Trello: ждут вашего ответа (${list.length})</b>\nС сегодняшнего дня бот сообщает лично, когда вас тегают в Trello.\n\n${list.slice(0, 15).map(line).join('\n')}${list.length > 15 ? `\n…и ещё ${list.length - 15}` : ''}\n\nОтветьте в карточках Trello — бот увидит ответ.`, undefined, { kind: 'trello_digest' });
    if (s?.ok) n++;
  }
  // Сводка = доставка: по отдельности это уже не шлём.
  await env.DB.prepare('UPDATE trello_pings SET sent_at=? WHERE sent_at IS NULL').bind(iso(now)).run();
  return n;
}
/** Утренний список (09:00): что ждёт ответа в Trello. Пусто — не пишем. */
export async function trelloMorning(env, send, now = Date.now()) {
  const ids = (await env.DB.prepare("SELECT DISTINCT to_tg FROM trello_pings WHERE to_tg IS NOT NULL AND sent_at IS NOT NULL AND kind!='member' AND answered_at IS NULL AND created_at >= ?").bind(iso(now - LIVE_DAYS * DAY)).all()).results || [];
  let n = 0;
  for (const { to_tg } of ids) {
    const list = (await openFor(env, to_tg, now)).filter(p => p.sent_at);
    if (!list.length) continue;
    await send(env, to_tg, `📋 <b>Trello: ждут вашего ответа (${list.length})</b>\n${list.slice(0, 15).map(line).join('\n')}`, undefined, { kind: 'trello_digest' });
    n++;
  }
  return n;
}
