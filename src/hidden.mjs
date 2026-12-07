// «Скрытые люди» (решение Анатолия 07.12.2026), как на сайте energoexpress.uz (energo-express-analytics src/hidden.mjs):
// человек не видит упоминаний некоторых коллег — ни в админке /desk, ни в личных сообщениях бота.
// Кто он в Service Desk: его Telegram ID из привязки сайта (KV SITE_DATA docs:tgof:<email>) или из HIDE_TG.
// В общих группах Telegram скрыть нельзя: там все видят одно и то же.
export const ALIASES = Object.freeze({
  'Алибек': ['алибек', 'alibek', 'kussainov', 'кусаинов', 'кусайнов', 'кусаин', 'kussain'],
});
// Чингиз не видит Алибека (Анатолий 07.12.2026). Почта — как на сайте.
export const HIDE_DEFAULT = Object.freeze({'cnurazkhanov@gmail.com': ['Алибек']});
// Если Telegram ID уже известен без привязки сайта: {'<tgId>': ['Алибек']}.
export const HIDE_TG = Object.freeze({});

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let cache = {at: 0, map: null};
/** tgId → hidden names, from the site's Telegram links; cached 5 minutes. */
async function tgMap(env) {
  if (cache.map && Date.now() - cache.at < 300e3) return cache.map;
  const map = new Map(Object.entries(HIDE_TG).map(([k, v]) => [String(k), v]));
  for (const [email, names] of Object.entries(HIDE_DEFAULT)) {
    const t = env.SITE_DATA ? await env.SITE_DATA.get('docs:tgof:' + email, 'json').catch(() => null) : null;
    if (t?.id) map.set(String(t.id), [...new Set([...(map.get(String(t.id)) || []), ...names])]);
  }
  cache = {at: Date.now(), map};
  return map;
}
export const resetHiddenCache = () => { cache = {at: 0, map: null}; };

/** Pattern of everything hidden from this Telegram user; null when nothing is hidden. */
export async function hideReFor(env, tgId) {
  if (!tgId || Number(tgId) < 0) return null;
  return hideRe((await tgMap(env)).get(String(tgId)) || []);
}
export function hideRe(names) {
  const words = [...new Set((names || []).flatMap(n => [n.toLowerCase(), ...(ALIASES[n] || [])]))].filter(Boolean);
  return words.length ? new RegExp(words.sort((a, b) => b.length - a.length).map(esc).join('|'), 'giu') : null;
}
export function mentions(value, re) {
  if (!re) return false;
  re.lastIndex = 0;
  const hit = re.test(typeof value === 'string' ? value : JSON.stringify(value ?? ''));
  re.lastIndex = 0;
  return hit;
}
export function scrubText(text, re) {
  if (!re) return text;
  return String(text).replace(new RegExp(`[\\p{L}\\p{N}_.-]*(?:${re.source})[\\p{L}\\p{N}_.@-]*`, 'giu'), '—');
}
/** Any JSON-able value with every mention removed from its strings. */
export function scrubDeep(v, re) {
  if (!re) return v;
  if (typeof v === 'string') return scrubText(v, re);
  if (Array.isArray(v)) return v.map(x => scrubDeep(x, re));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubDeep(x, re)]));
  return v;
}
