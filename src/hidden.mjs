// Копия src/hidden.mjs сайта energoexpress.uz (07.12.2026). Меняете там — поменяйте и здесь.
// С 11.12 списки скрытых приходят и из справочника сайта (team:dir, поле hide), HIDE_DEFAULT — запасной.
// «Скрытые люди» (решение Анатолия 07.12.2026): человек на сайте не должен видеть упоминаний некоторых коллег.
//   Кого скрыть: KV USERS user:<email> поле `hide` (список имён) плюс список по умолчанию ниже.
//   Как: «Задачи» и EnerGoDoc убирают задачи и карточки, где скрытый человек упомянут; и страховка на весь сайт —
//   каждый текстовый ответ (страницы, данные, скрипты) для такого пользователя чистится от имени, фамилии и почты.
// Файлы (PDF, фото, Excel) страховка не читает: в EnerGoDoc файл отдаётся, только если он из видимой карточки.

// Как человека могут написать в источниках (Trello, Service Desk, Telegram, журнал, почта).
export const ALIASES = Object.freeze({
  'Алибек': ['алибек', 'alibek', 'kussainov', 'кусаинов', 'кусайнов', 'кусаин', 'kussain'],
});
// По умолчанию: Чингиз не видит Алибека (Анатолий 07.12.2026).
export const HIDE_DEFAULT = Object.freeze({'cnurazkhanov@gmail.com': ['Алибек']});

const norm = e => String(e || '').trim().toLowerCase();
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Names hidden from this member: defaults by e-mail plus the `hide` list of their KV record. */
export function hiddenFor(email, user = null) {
  const own = Array.isArray(user?.hide) ? user.hide.filter(n => typeof n === 'string' && n.trim()).map(n => n.trim()) : [];
  return [...new Set([...(HIDE_DEFAULT[norm(email)] || []), ...own])];
}

/** One case-insensitive pattern for all spellings of the hidden names; null when nobody is hidden. */
export function hideRe(names) {
  const words = [...new Set((names || []).flatMap(n => [n.toLowerCase(), ...(ALIASES[n] || [])]))].filter(Boolean);
  return words.length ? new RegExp(words.sort((a, b) => b.length - a.length).map(esc).join('|'), 'giu') : null;
}

/** Whether a value (item, card, any JSON) mentions a hidden person. */
export function mentions(value, re) {
  if (!re) return false;
  re.lastIndex = 0;
  const hit = re.test(typeof value === 'string' ? value : JSON.stringify(value ?? ''));
  re.lastIndex = 0;
  return hit;
}

// Rest of a word after the name (Алибеком, Kussainov's), so no endings remain on the page.
const WORD_TAIL = '[\\p{L}\\p{N}_.@-]*';
/** Removes every mention from a text; e-mail addresses and word endings go with it. */
export function scrubText(text, re) {
  if (!re) return text;
  const full = new RegExp(`[\\p{L}\\p{N}_.-]*(?:${re.source})${WORD_TAIL}`, 'giu');
  return String(text).replace(full, '—');
}

const TEXT_TYPES = /^(text\/|application\/(json|javascript|xml)|image\/svg)/i;
/** Safety net for the whole site: a text response that still mentions a hidden person is cleaned. */
export async function redactResponse(response, re, banner = '') {
  if (!re || !response?.body) return response;
  const type = response.headers.get('Content-Type') || '';
  if (!TEXT_TYPES.test(type)) return response;
  const text = await response.text();
  const withBanner = t => banner && /text\/html/i.test(type) ? t.replace(/<body([^>]*)>/i, m => m + banner) : t;
  if (!mentions(text, re) && !banner) return new Response(text, response);
  const headers = new Headers(response.headers);
  headers.delete('Content-Length'); headers.delete('ETag');
  headers.set('Cache-Control', 'private, no-store');
  return new Response(withBanner(scrubText(text, re)), {status: response.status, statusText: response.statusText, headers});
}

/** EnerGoDoc data without the cards that mention a hidden person. */
export function hideInView(view, re) {
  if (!re || !view?.cards) return view;
  return {...view, cards: view.cards.filter(c => !mentions(c, re))};
}

/** Плашка владельцу в режиме просмотра «глазами» другого человека. */
export const previewBanner = name => `<div style="position:sticky;top:0;z-index:9999;background:#fff3cd;border-bottom:1px solid #e0c36a;padding:8px 14px;font:14px system-ui,sans-serif;color:#5a4500">Просмотр глазами: <b>${String(name).replace(/[&<>"']/g, '')}</b> — скрытые люди убраны (права остаются ваши). <a href="/app/hide-preview?off=1" style="color:#256a40;font-weight:700">Выйти из просмотра</a></div>`;

// ---------- Service Desk ----------
// Кто из скрывающих сейчас в Telegram: почта из HIDE_DEFAULT → привязка Telegram в EnerGoDoc (KV сайта docs:tgof:<email>).
let tgCache = null, tgAt = 0;
export async function hiddenViewersTg(env) {
  if (tgCache && Date.now() - tgAt < 600e3) return tgCache;
  const out = {};
  for (const email of Object.keys(HIDE_DEFAULT)) {
    const v = env.SITE_DATA ? await env.SITE_DATA.get('docs:tgof:' + email, 'json').catch(() => null) : null;
    if (v?.id) out[String(v.id)] = HIDE_DEFAULT[email];
  }
  // Списки скрытых из справочника сайта (team:dir, поле hide; 11.12): правка на сайте («Команда и доступ») сразу действует и здесь.
  const { readDir } = await import('./teamdir.mjs');
  const dir = await readDir(env).catch(() => null);
  for (const p of (dir && dir.people) || []) if (p.tg && Array.isArray(p.hide) && p.hide.length) out[String(p.tg)] = [...new Set([...(out[String(p.tg)] || []), ...p.hide])];
  tgCache = out; tgAt = Date.now();
  return out;
}
export const resetHiddenCache = () => { tgCache = null; tgAt = 0; };

/** Скрытые имена для зрителя: по почте (вход через сайт) и/или по Telegram ID. */
export async function hiddenForViewer(env, { email, tgId } = {}) {
  const byTg = tgId ? (await hiddenViewersTg(env))[String(tgId)] || [] : [];
  const { readDir } = await import('./teamdir.mjs');
  const dir = email ? await readDir(env).catch(() => null) : null;
  const byDir = ((dir && dir.people) || []).find(p => String(p.email || '').toLowerCase() === String(email).trim().toLowerCase())?.hide || [];
  return [...new Set([...hiddenFor(email), ...byTg, ...byDir])];
}

// Группы: скрываем, если в группе состоит кто-то из скрывающих (проверка getChatMember, кэш 10 минут).
const groupCache = new Map();
export async function hiddenForChat(env, chatId, tg) {
  const viewers = await hiddenViewersTg(env);
  if (Number(chatId) > 0) return viewers[String(chatId)] || [];
  const ids = Object.keys(viewers);
  if (!ids.length) return [];
  const c = groupCache.get(chatId);
  if (c && Date.now() - c.at < 600e3) return c.names;
  let names = [];
  for (const id of ids) {
    const r = await tg(env, 'getChatMember', { chat_id: chatId, user_id: Number(id) }).catch(() => null);
    if (r?.ok && !['left', 'kicked'].includes(r.result?.status)) names.push(...viewers[id]);
  }
  names = [...new Set(names)];
  groupCache.set(chatId, { at: Date.now(), names });
  return names;
}

/** Текст сообщения бота для того, кто скрывает: строки с упоминанием убираем, остатки вычищаем. null — не отправлять. */
export function scrubMessage(text, re) {
  if (!re) return text;
  const lines = String(text).split('\n');
  const kept = lines.filter(l => !mentions(l, re));
  if (!kept.join('').trim()) return null;
  return scrubText(kept.join('\n'), re);
}
