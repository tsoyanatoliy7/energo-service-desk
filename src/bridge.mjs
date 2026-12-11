// Канал «бот оплат → Service Desk» (решение Анатолия 11.12.2026: ботов не объединяем, но бот оплат может пушить сервисного
// бота и получать от него данные). Cloudflare Service Binding: сайт energoexpress.uz (воркер energo-express-analytics-staging-v10)
// зовёт этот класс напрямую внутри Cloudflare (binding DESK_BOT, entrypoint PayBridge). Публичного адреса нет, секретов нет.
// Обратное направление уже есть: Service Desk кладёт напоминания в KV сайта (docs:nudgeq, payments.mjs).
// Что умеет (и только это):
//   ping()                         — проверка связи, версия
//   user(tgId)                     — знает ли Service Desk этого человека (писал ли он @EnerGosdbot): имя, роль, отдел
//   notify({tgId, text, ref})      — одно сообщение человеку, который уже есть в базе Service Desk; с пометкой «от бота оплат»;
//                                    повтор с тем же ref за сутки не отправляется (KV сайта bridge:sent:<ref>).
// Задач здесь не заводит и счетами не занимается (payments.mjs: счета ведёт только бот оплат).
import { send } from './bot.mjs';

const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

export async function bridgeUser(env, tgId) {
  const id = Number(tgId); if (!Number.isSafeInteger(id) || id <= 0) return { known: false };
  const u = await env.DB.prepare('SELECT tg_id, full_name, username, role, department FROM users WHERE tg_id = ?').bind(id).first().catch(() => null);
  return u ? { known: true, name: u.full_name, username: u.username || '', role: u.role, department: u.department } : { known: false };
}

export async function bridgeNotify(env, { tgId, text, ref } = {}, sendImpl = send) {
  const u = await bridgeUser(env, tgId);
  if (!u.known || u.role === 'pending') return { ok: false, reason: 'unknown_user' };
  const body = String(text || '').trim().slice(0, 3500);
  if (!body) return { ok: false, reason: 'empty' };
  const key = ref ? 'bridge:sent:' + String(ref).replace(/[^\w:.-]/g, '').slice(0, 80) : '';
  if (key && env.SITE_DATA && await env.SITE_DATA.get(key)) return { ok: true, dup: true };
  const r = await sendImpl(env, Number(tgId), `💳 <b>От бота оплат (EnerGoDoc)</b>\n${esc(body)}`, null, { kind: 'paybot' });
  if (r?.ok === false) return { ok: false, reason: String(r.description || 'telegram').slice(0, 120) };
  if (key && env.SITE_DATA) await env.SITE_DATA.put(key, '1', { expirationTtl: 86400 });
  return { ok: true };
}
// Сам класс для Cloudflare — в bridge-entry.mjs (node-тесты не знают модуль cloudflare:workers).
