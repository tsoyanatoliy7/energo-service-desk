// Клиенты (не из белого списка сотрудников). Анатолий 09.12: клиентам служебное не показывать;
// подача заявки клиентом — отдельная схема (ждёт решения). Пока: одна строка с поддержкой, не чаще раза в 12 ч.
import { iso } from './db.mjs';
export const SUPPORT_TEXT = 'Здравствуйте! Спасибо, что написали в EnerGo 💚 Если что-то не так с зарядкой, позвоните, пожалуйста, в нашу поддержку: +998 55 517 07 00, Вам обязательно помогут.';
export async function onClientMessage(env, msg, { send }) {
  if (!msg?.from?.id) return;
  const k = 'cl:' + msg.from.id;
  const r = await env.DB.prepare('SELECT at FROM bot_settings WHERE k=?').bind(k).first().catch(() => null);
  if (r && Date.now() - new Date(r.at).getTime() < 12 * 3600e3) return;
  await env.DB.prepare('INSERT INTO bot_settings(k,v,at) VALUES(?,?,?) ON CONFLICT(k) DO UPDATE SET at=excluded.at').bind(k, '1', iso()).run();
  return send(env, msg.from.id, SUPPORT_TEXT);
}
