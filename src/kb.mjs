// База знаний Service Desk (Анатолий 11.12.2026: прикрепить к Service Desk; позже — единое окно админки на сайте).
// Источник — kb/*.md → src/kb-data.mjs. Копия в D1 kb_articles: её читает и сайт (D1-привязка DESK).
// Суммы договоров и аренды в базу не попадают (решение Анатолия 09.12).
import { KB, KB_VER } from './kb-data.mjs';
import { iso } from './db.mjs';

export const KB_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS kb_articles (slug TEXT PRIMARY KEY, section TEXT NOT NULL, title TEXT NOT NULL, owner TEXT, body TEXT NOT NULL, updated_at TEXT NOT NULL)`,
];
const esc = x => String(x ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

/** Залить статьи в D1, если версия изменилась. */
export async function syncKb(env) {
  const cur = await env.DB.prepare("SELECT v FROM bot_settings WHERE k='kb_ver'").first().catch(() => null);
  if (cur?.v === KB_VER) return false;
  const now = iso();
  await env.DB.prepare('DELETE FROM kb_articles').run();
  for (const a of KB) await env.DB.prepare('INSERT INTO kb_articles(slug,section,title,owner,body,updated_at) VALUES(?,?,?,?,?,?)').bind(a.slug, a.section, a.title, a.owner || null, a.body, now).run();
  await env.DB.prepare("INSERT INTO bot_settings(k,v,at) VALUES('kb_ver',?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v, at=excluded.at").bind(KB_VER, now).run();
  return true;
}

const words = q => String(q || '').toLowerCase().replace(/ё/g, 'е').split(/[^a-zа-я0-9ўқғҳ]+/i).filter(w => w.length >= 3).map(w => w.slice(0, 5));
/** Поиск: совпадения основ слов в заголовке (×3) и тексте. */
export function searchKb(q, limit = 3) {
  const ws = words(q);
  if (!ws.length) return [];
  return KB.map(a => {
    const t = a.title.toLowerCase().replace(/ё/g, 'е'), b = a.body.toLowerCase().replace(/ё/g, 'е');
    const score = ws.reduce((s, w) => s + (t.includes(w) ? 3 : 0) + (b.includes(w) ? 1 : 0), 0);
    return { a, score };
  }).filter(x => x.score > 0).sort((x, y) => y.score - x.score).slice(0, limit).map(x => x.a);
}

export function kbText(q) {
  const found = searchKb(q);
  if (!found.length) return `В базе знаний ничего не нашёл по «${esc(q)}». Попробуйте другими словами: «заряд не идёт», «возврат», «баланс».`;
  return '📚 База знаний:\n\n' + found.map(a => `<b>${esc(a.title)}</b>${a.owner ? ` · ${esc(a.owner)}` : ''}\n${esc(a.body.replace(/^Владелец:.*\n?/m, '').slice(0, 900))}`).join('\n\n———\n\n');
}
