// Группа Energo-Tech: туда EnergoBot присылает OCPP-статусы станций (Faulted, AcPowerLoss и т.п.).
// Решение Анатолия 09.12.2026: бот Service Desk отслеживает статусы, в группу ничего не пишет, переписку людей не читает.
// Правила автозаявок (Анатолий 09.12, «все 5 правил» по сверке архива Energo-Tech с жалобами колл-центра):
//  1) задача по станции получает статусы станции за сутки (диагноз сразу в задаче);
//  2) серьёзные коды (силовой модуль, ошибка заряда, счётчик; замок коннектора 3 раза за сутки) → задача Алибеку, потом Озод;
//  3) аварийная кнопка → задача Озоду (нужен человек на месте);
//  4) пропал свет / нет связи с контроллером → задача, только если держится 3 часа; массовое отключение света — не задача;
//  5) 09:00 сводка Алибеку и Озоду, по понедельникам — список хронически офлайн станций Озоду.
import { iso, createTicket, getTicket, addEvent, ticketNo } from './db.mjs';

export const TECH_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS station_events (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, msg_id INTEGER NOT NULL,
    station_no INTEGER, evse TEXT, place TEXT, connector INTEGER, status TEXT, error_code TEXT, vendor_code TEXT, ts TEXT, created_at TEXT NOT NULL,
    UNIQUE(chat_id, msg_id))`,
  `CREATE INDEX IF NOT EXISTS station_events_st ON station_events(station_no, ts)`,
];
export const TECH_MIGRATIONS = ['ALTER TABLE tg_groups ADD COLUMN mode TEXT',
  `CREATE TABLE IF NOT EXISTS station_offline (station_no INTEGER NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (station_no, day))`];
const H = 3600e3;
const esc = x => String(x ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const tashDay = ms => new Date(ms + 5 * H).toISOString().slice(0, 10);

// Коды → что делать. Доли жалоб — сверка 09.12 (station-дни с жалобой клиента в тот же/следующий день).
export function ruleFor(ev) {
  const v = String(ev.vendor_code || ''), e = String(ev.error_code || '');
  if (/emergency/i.test(v) || /emergency/i.test(e)) return { kind: 'emergency', to: 'ozod', pr: 'P1', why: 'нажата или сломана аварийная кнопка — нужен человек на месте (повернуть кнопку)' };
  if (/ModuleCommunicationFailure|ModuleHardwareFailure/i.test(v)) return { kind: 'serious', to: 'alibek', pr: 'P1', why: 'нет связи с силовым модулем (жалобы клиентов в 28% таких случаев)' };
  if (/chargeerror|Dischargecircuitfault|Parallelswitchfault/i.test(v)) return { kind: 'serious', to: 'alibek', pr: 'P1', why: 'ошибка зарядной цепи (жалобы в 22%)' };
  if (/PowerMeterFailure/i.test(e)) return { kind: 'serious', to: 'alibek', pr: 'P1', why: 'ошибка счётчика (жалобы в 21%)' };
  if (/ConnectorLockFailure/i.test(e)) return { kind: 'lock', to: 'alibek', pr: 'P2', why: 'замок коннектора: 3 ошибки за сутки (жалобы в 14%)' };
  if (/AcPowerLoss/i.test(v)) return { kind: 'power', to: 'ozod', pr: 'P2', why: 'нет питания на станции 3 часа — свет на локации' };
  if (/CCUcommunicationfailure/i.test(v)) return { kind: 'ccu', to: 'alibek', pr: 'P2', why: 'нет связи с контроллером 3 часа — перезагрузить удалённо' };
  return null;
}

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
export async function onTechMessage(env, msg, now = Date.now(), deps = null) {
  const p = parseStatus(msg.text || msg.caption);
  if (!p) return false;
  await env.DB.prepare(`INSERT OR IGNORE INTO station_events(chat_id,msg_id,station_no,evse,place,connector,status,error_code,vendor_code,ts,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).bind(msg.chat.id, msg.message_id, p.station_no, p.evse, p.place, p.connector, p.status, p.error_code, p.vendor_code, p.ts || iso(now), iso(now)).run();
  await env.DB.prepare('DELETE FROM station_events WHERE created_at < ?').bind(iso(now - 90 * 864e5)).run();
  if (deps && env.TECH_RULES !== 'off') await applyRules(env, { ...p, ts: p.ts || iso(now) }, deps, now).catch(e => console.error('tech rules', e?.stack || e));
  return true;
}

/** Сводки «Cтанции Offline …» и «не отправляли heartbeat …»: считаем упоминания станции за день. */
export async function onOfflineMessage(env, text, now = Date.now()) {
  if (!/Offline|heartbeat/i.test(text || '')) return false;
  const nums = [...new Set([...String(text).matchAll(/EnerGo\s*(\d+)/gi)].map(m => +m[1]))];
  for (const n of nums) await env.DB.prepare('INSERT INTO station_offline(station_no,day,n) VALUES(?,?,1) ON CONFLICT(station_no,day) DO UPDATE SET n=n+1').bind(n, tashDay(now)).run();
  return nums.length > 0;
}

export async function person(env, re) {
  const rows = (await env.DB.prepare("SELECT * FROM users WHERE role<>'pending'").all()).results || [];
  return rows.find(u => re.test(u.full_name || '') || re.test(u.username || '')) || null;
}
export const people = async env => ({ alibek: await person(env, /алибек|alibek/i), ozod: await person(env, /озод|ozod/i) });

/** Статусы станции за сутки — для задачи (правило 1). */
export async function statusDigest(env, stationNo, now = Date.now(), hours = 24) {
  if (!stationNo) return '';
  const rows = (await env.DB.prepare(`SELECT connector, status, COALESCE(vendor_code, error_code) AS code, COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last
    FROM station_events WHERE station_no=? AND ts >= ? GROUP BY connector, status, code ORDER BY last DESC LIMIT 6`).bind(stationNo, iso(now - hours * H)).all()).results || [];
  const off = await env.DB.prepare('SELECT n FROM station_offline WHERE station_no=? AND day=?').bind(stationNo, tashDay(now)).first();
  if (!rows.length && !off) return `Energo-Tech за ${hours} ч: ошибок по EnerGo ${stationNo} нет.`;
  const t = x => new Date(new Date(x).getTime() + 5 * H).toISOString().slice(11, 16);
  return `Energo-Tech за ${hours} ч по EnerGo ${stationNo}:\n` + rows.map(r => `• коннектор ${r.connector ?? '?'}: ${r.status} ${r.code || ''} ×${r.n} (${t(r.first)}–${t(r.last)})`).join('\n') + (off ? `\n• в сводках «офлайн» сегодня: ${off.n} раз` : '');
}

async function openAuto(env, stationNo) {
  return env.DB.prepare("SELECT id FROM tickets WHERE station=? AND title LIKE '[Energo-Tech]%' AND status<>'closed' ORDER BY id DESC LIMIT 1").bind('EnerGo ' + stationNo).first();
}

/** Правила 2–4: по новому статусу решаем, нужна ли задача. Одна открытая автозадача на станцию. */
export async function applyRules(env, ev, deps, now = Date.now()) {
  if (!ev.station_no || ev.status !== 'Faulted') return null;
  const r = ruleFor(ev);
  if (!r) return null;
  // Анатолий 16.12: «только важное + 2 сводки» — задачи лишь по аварийной кнопке, счётчику, модулю, зарядной цепи; остальное в сводках 09:00 и 18:00.
  if (env.TECH_RULES === 'important' && !['serious', 'emergency'].includes(r.kind)) return null;
  const since = k => iso(now - k * H);
  const same = `station_no=? AND (vendor_code IS ? OR vendor_code=?) AND (error_code IS ? OR error_code=?)`;
  const sb = [ev.station_no, ev.vendor_code, ev.vendor_code, ev.error_code, ev.error_code];
  if (r.kind === 'lock') {
    const c = await env.DB.prepare(`SELECT COUNT(*) AS n FROM station_events WHERE ${same} AND connector IS ? AND ts>=?`).bind(...sb, ev.connector, since(24)).first();
    if ((c?.n || 0) < 3) return null;
  }
  if (r.kind === 'power' || r.kind === 'ccu') {
    // Держится 3 часа: первая такая ошибка за последние 6 часов была не меньше 3 часов назад.
    const f = await env.DB.prepare(`SELECT MIN(ts) AS first FROM station_events WHERE ${same} AND ts>=?`).bind(...sb, since(6)).first();
    if (!f?.first || new Date(ev.ts).getTime() - new Date(f.first).getTime() < 3 * H) return null;
    if (r.kind === 'power') {
      // Массовое отключение: ещё 2+ станции того же района без света за последний час — это сети, не поломка.
      const area = String(ev.place || '').split(/[,\s]/)[0];
      const m = area ? await env.DB.prepare(`SELECT COUNT(DISTINCT station_no) AS n FROM station_events WHERE vendor_code='AcPowerLoss' AND station_no<>? AND place LIKE ? AND ts>=?`).bind(ev.station_no, area + '%', since(1)).first() : null;
      if ((m?.n || 0) >= 2) return null;
    }
  }
  const { alibek, ozod } = await people(env);
  const to = r.to === 'alibek' ? alibek : ozod;
  if (!to) return null;
  const st = 'EnerGo ' + ev.station_no;
  const digest = await statusDigest(env, ev.station_no, now);
  const open = await openAuto(env, ev.station_no);
  if (open) { await addEvent(env, open.id, to.tg_id, 'station_status', `${r.why}\n${digest}`.slice(0, 1000)); return { updated: open.id }; }
  // Защита от лавины: не больше 15 автозадач в сутки.
  const today = await env.DB.prepare("SELECT COUNT(*) AS n FROM tickets WHERE title LIKE '[Energo-Tech]%' AND created_at>=?").bind(since(24)).first();
  if ((today?.n || 0) >= Number(env.TECH_MAX_DAY || 15)) return null;
  const author = r.to === 'alibek' ? (ozod || alibek) : (alibek || ozod);
  const due = iso(now + (r.pr === 'P1' ? 4 : 24) * H);
  const id = await createTicket(env, {
    title: `[Energo-Tech] ${st}${ev.place ? ' (' + ev.place + ')' : ''}: ${r.kind === 'emergency' ? 'аварийная кнопка' : r.kind === 'power' ? 'нет питания' : 'ошибка ' + (ev.vendor_code || ev.error_code)}`.slice(0, 120),
    description: `Автозадача по статусам станции: ${r.why}.\n${digest}`,
    priority: r.pr, due_at: due, author_id: author.tg_id, assignee_id: to.tg_id, station: st,
    next_assignee: r.to === 'alibek' && ozod && ozod.tg_id !== to.tg_id ? ozod.tg_id : null,
  });
  await deps.notifyAssignee(env, await getTicket(env, id), author.tg_id, '⚡ Energo-Tech: задача по станции');
  return { created: id };
}

/** Правило 5: утренняя сводка (и по понедельникам хронический офлайн). */
export async function morningDigest(env, { send }, weekly = false, now = Date.now(), evening = false) {
  const { alibek, ozod } = await people(env);
  const from = iso(now - (evening ? 9 : 24) * H);
  const rows = (await env.DB.prepare(`SELECT station_no, MAX(place) AS place, COALESCE(vendor_code, error_code) AS code, COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last
    FROM station_events WHERE ts>=? AND station_no IS NOT NULL GROUP BY station_no, code`).bind(from).all()).results || [];
  const long = rows.filter(r => new Date(r.last) - new Date(r.first) >= 3 * H).sort((a, b) => (new Date(b.last) - new Date(b.first)) - (new Date(a.last) - new Date(a.first))).slice(0, 15);
  const lines = long.map(r => `• EnerGo ${r.station_no}${r.place ? ' (' + esc(r.place) + ')' : ''}: ${esc(r.code)}, ${Math.round((new Date(r.last) - new Date(r.first)) / H)} ч`);
  // Нет долгих ошибок — не пишем (без пустых сообщений).
  if (lines.length) for (const u of [alibek, ozod].filter(Boolean)) await send(env, u.tg_id, `⚡ Energo-Tech ${evening ? 'за день (с 09:00)' : 'за сутки'}: ошибки дольше 3 часов\n${lines.join('\n')}`, undefined, { kind: 'tech_digest' });
  if (weekly && ozod) {
    const days = [...Array(7)].map((_, i) => tashDay(now - (i + 1) * 864e5));
    const chronic = (await env.DB.prepare(`SELECT station_no, COUNT(*) AS d FROM station_offline WHERE day IN (${days.map(() => '?').join(',')}) AND n>20 GROUP BY station_no HAVING d>=5 ORDER BY station_no`).bind(...days).all()).results || [];
    if (chronic.length) await send(env, ozod.tg_id, `📴 Хронически офлайн (больше 20 сводок в день, 5+ дней за неделю): ${chronic.map(r => 'EnerGo ' + r.station_no).join(', ')}.\nРешите по каждой: ремонт, отключить или убрать из мониторинга.`, undefined, { kind: 'tech_offline' });
  }
  return { long: long.length };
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
