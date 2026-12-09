// Группа Energo-Tech: туда EnergoBot присылает OCPP-статусы станций (Faulted, AcPowerLoss и т.п.).
// Решение Анатолия 09.12.2026: бот Service Desk только отслеживает статусы. В группу ничего не пишет,
// задач из неё не создаёт, переписку людей не читает. Правила автозаявок — отдельно, после разбора данных.
import { iso } from './db.mjs';

export const TECH_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS station_events (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, msg_id INTEGER NOT NULL,
    station_no INTEGER, evse TEXT, place TEXT, connector INTEGER, status TEXT, error_code TEXT, vendor_code TEXT, ts TEXT, created_at TEXT NOT NULL,
    UNIQUE(chat_id, msg_id))`,
  `CREATE INDEX IF NOT EXISTS station_events_st ON station_events(station_no, ts)`,
];
export const TECH_MIGRATIONS = ['ALTER TABLE tg_groups ADD COLUMN mode TEXT'];

export const isTechTitle = title => /energo[\s_-]*tech/i.test(String(title || ''));

/** «Станция EVSE_2_energo0087 Янгирабат, EnerGo 84 прислала статус Faulted {json}» → поля. Иначе null. */
export function parseStatus(text) {
  const s = String(text || '');
  const m = s.match(/Станция\s+(EVSE_\d+_energo\d+)\s+([\s\S]*?)\s+прислала\s+статус\s+(\w+)/i);
  if (!m) return null;
  const no = m[2].match(/EnerGo\s*(\d+)\s*$/i);
  const place = m[2].replace(/,?\s*EnerGo\s*\d+\s*$/i, '').trim();
  let j = {};
  const js = s.match(/\{[\s\S]*\}/);
  if (js) { try { j = JSON.parse(js[0]); } catch { j = {}; } }
  return {
    evse: m[1], station_no: no ? +no[1] : null, place: place.slice(0, 120) || null,
    status: j.status || m[3], connector: Number.isFinite(+j.connectorId) ? +j.connectorId : null,
    error_code: j.errorCode || null, vendor_code: j.vendorErrorCode || null, ts: j.timestamp || null,
  };
}

/** Сообщение из tech-группы (в том числе от другого бота). Ничего не отвечает. */
export async function onTechMessage(env, msg, now = Date.now()) {
  const p = parseStatus(msg.text || msg.caption);
  if (!p) return false;
  await env.DB.prepare(`INSERT OR IGNORE INTO station_events(chat_id,msg_id,station_no,evse,place,connector,status,error_code,vendor_code,ts,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).bind(msg.chat.id, msg.message_id, p.station_no, p.evse, p.place, p.connector, p.status, p.error_code, p.vendor_code, p.ts || iso(now), iso(now)).run();
  await env.DB.prepare('DELETE FROM station_events WHERE created_at < ?').bind(iso(now - 90 * 864e5)).run();
  return true;
}

/** Сводка для админки и разбора: сколько каких статусов по станциям за N дней. */
export async function techSummary(env, days = 7, now = Date.now()) {
  const since = iso(now - days * 864e5);
  const byStation = (await env.DB.prepare(`SELECT station_no, place, COUNT(*) AS n, SUM(status='Faulted') AS faulted, MAX(ts) AS last
    FROM station_events WHERE created_at >= ? GROUP BY station_no ORDER BY faulted DESC, n DESC LIMIT 30`).bind(since).all()).results || [];
  const byCode = (await env.DB.prepare(`SELECT status, COALESCE(vendor_code, error_code) AS code, COUNT(*) AS n
    FROM station_events WHERE created_at >= ? GROUP BY status, code ORDER BY n DESC LIMIT 30`).bind(since).all()).results || [];
  return { days, byStation, byCode };
}
