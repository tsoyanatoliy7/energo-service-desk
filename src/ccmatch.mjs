// Автоответ в группе Top Contact при 100% совпадении заявки с ошибкой станции (Анатолий 16.12.2026: «да»).
// Отвечаем reply'ем, только если совпало всё: станция, коннектор (если указан в заявке), ошибка в Energo-Tech за 3 часа до заявки,
// и код ошибки объясняет тип жалобы. Иначе — молчим, совпадение пишем в cc_matches (для задачи/разбора).
// Только группа Top Contact (название с «Top Contact»). В клиентские группы (energo_support) — никогда.
import { iso } from './db.mjs';

const H = 3600e3;
export const CCMATCH_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS cc_matches (id INTEGER PRIMARY KEY AUTOINCREMENT, complaint_id INTEGER NOT NULL, station_no INTEGER, connector INTEGER, code TEXT, replied INTEGER NOT NULL, reason TEXT, created_at TEXT NOT NULL)`,
];
const esc = x => String(x ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const hm = ts => new Date(new Date(ts).getTime() + 5 * H).toISOString().slice(11, 16); // Ташкент

export function connectorOf(text) {
  const m = String(text || '').match(/(?:Номер\s+коннектора|коннектор\w*)\s*[:№#-]?\s*(\d{1,2})/i);
  return m ? +m[1] : null;
}

/** Какой ответ уместен для пары «тип жалобы → код ошибки». null — не 100%. */
export function replyFor(kind, code, st, conn, ts) {
  const c = String(code || ''), at = hm(ts), name = `EnerGo ${st}${conn ? ', коннектор ' + conn : ''}`;
  const down = ['Станция не работает', 'Заряд не идёт'].includes(kind);
  if (down && /AcPowerLoss/i.test(c))
    return `🤖 ${name}: с ${at} на станции нет электропитания — это отключение у электросетей, а не поломка. Скажите клиенту, что станция заработает, как только дадут свет, и предложите ближайшую станцию. Озоду передано.`;
  if (down && /emergency/i.test(c))
    return `🤖 ${name}: в ${at} на станции нажата аварийная кнопка. Клиенту: повернуть красную кнопку против часовой стрелки (влево) до щелчка и начать заряд заново. Не помогло — Озоду передано, выедут на место.`;
  if (kind === 'Не завершить заряд / коннектор' && /ConnectorLockFailure/i.test(c))
    return `🤖 ${name}: в ${at} станция сообщила об ошибке замка коннектора. Клиенту: 1) нажать «Стоп» на экране; 2) зажать кнопку на коннекторе до конца и потянуть; 3) не выходит — видео-инструкция: https://www.youtube.com/watch?v=6kd2PprO_BA. Не помогло за 10 минут — Алибек снимет блокировку удалённо.`;
  return null;
}

export async function matchComplaint(env, msg, complaintId, c, { send }, now = Date.now()) {
  if (!c?.station_no) return null;
  const g = await env.DB.prepare('SELECT title FROM tg_groups WHERE chat_id=?').bind(msg.chat.id).first();
  if (!/top\s*-?contact/i.test(g?.title || '')) return null;
  const conn = connectorOf(msg.text || msg.caption);
  const rows = (await env.DB.prepare(`SELECT connector, COALESCE(vendor_code, error_code) AS code, MAX(ts) AS last FROM station_events
    WHERE station_no=? AND ts>=? AND ts<=? GROUP BY connector, code ORDER BY last DESC`).bind(c.station_no, iso(now - 3 * H), iso(now + 5 * 60e3)).all()).results || [];
  if (!rows.length) return null;
  const same = conn ? rows.filter(r => r.connector === conn) : rows;
  let text = null, hit = same[0] || rows[0], reason = conn && !same.length ? 'другой коннектор' : 'код не объясняет жалобу';
  for (const r of same) { text = replyFor(c.kind, r.code, c.station_no, conn, r.last); if (text) { hit = r; break; } }
  if (text && env.CC_AUTOREPLY !== 'off') {
    await send(env, msg.chat.id, esc(text), undefined, { kind: 'cc_autoreply', extra: { reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true } } });
  }
  await env.DB.prepare('INSERT INTO cc_matches(complaint_id,station_no,connector,code,replied,reason,created_at) VALUES(?,?,?,?,?,?,?)')
    .bind(complaintId, c.station_no, hit?.connector ?? null, hit?.code ?? null, text && env.CC_AUTOREPLY !== 'off' ? 1 : 0, text ? null : reason, iso(now)).run();
  return { replied: !!text, code: hit?.code };
}
