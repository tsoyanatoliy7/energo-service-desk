// Утренняя сводка состояния сети в группу «EnerGo Express» (решение Анатолия 18.12.2026):
// в 09:00 по Ташкенту — что было со станциями вчера (00:00–24:00) и ночью (00:00–09:00).
// Шлётся ТОЛЬКО в чат из переменной NET_DIGEST_CHAT (боевой: EnerGo Express -1002667712963). Нет переменной — не шлётся никуда.
// Источники: station_events (статусы Energo-Tech), station_offline (сводки офлайн, ~1 в час),
// station_complaints (заявки колл-центра, без персданных), tickets (задачи по станциям).
import { iso, ticketNo } from './db.mjs';

const H = 3600e3;
const esc = x => String(x ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const tash = ms => new Date(ms + 5 * H);
const hhmm = x => tash(new Date(x).getTime()).toISOString().slice(11, 16);
const ddmm = ms => { const d = tash(ms).toISOString(); return d.slice(8, 10) + '.' + d.slice(5, 7); };
const dur = ms => ms >= H ? Math.round(ms / H) + ' ч' : Math.max(1, Math.round(ms / 60e3)) + ' мин';
const nums = (list, max = 12) => list.slice(0, max).map(n => n).join(', ') + (list.length > max ? ` и ещё ${list.length - max}` : '');

// Понятные названия кодов (для руководства, не для сервиса).
const CODE = [
  [/emergency/i, 'аварийная кнопка'], [/ModuleCommunicationFailure|ModuleHardwareFailure/i, 'силовой модуль'],
  [/chargeerror|Dischargecircuitfault|Parallelswitchfault/i, 'зарядная цепь'], [/PowerMeterFailure/i, 'счётчик'],
  [/ConnectorLockFailure/i, 'замок коннектора'], [/AcPowerLoss/i, 'нет питания'], [/CCUcommunicationfailure/i, 'нет связи с контроллером'],
  [/overcurrent/i, 'перегрузка по току'],
];
export const codeName = c => (CODE.find(([re]) => re.test(String(c || ''))) || [null, String(c || 'ошибка')])[1];

/** Окна по Ташкенту для момента now (обычно 09:00): вчера 00–24 и ночь 00:00–now. */
export function windows(now = Date.now()) {
  const t = tash(now), midnight = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate()) - 5 * H;
  return { yFrom: midnight - 24 * H, yTo: midnight, nFrom: midnight, nTo: now, today: tash(now).toISOString().slice(0, 10), yday: tash(midnight - 1).toISOString().slice(0, 10) };
}

async function errors(env, from, to) {
  const rows = (await env.DB.prepare(`SELECT station_no, MAX(place) AS place, COALESCE(vendor_code, error_code) AS code, COUNT(*) AS n, MIN(ts) AS first, MAX(ts) AS last
    FROM station_events WHERE ts>=? AND ts<? AND station_no IS NOT NULL AND status='Faulted' GROUP BY station_no, code`).bind(iso(from), iso(to)).all()).results || [];
  const stations = new Set(rows.map(r => r.station_no));
  const total = rows.reduce((s, r) => s + r.n, 0);
  // Главное: по станции — самая долгая проблема; сортировка по длительности, потом по числу сигналов.
  const by = new Map();
  for (const r of rows) {
    const len = new Date(r.last) - new Date(r.first), cur = by.get(r.station_no);
    if (!cur || len > cur.len || (len === cur.len && r.n > cur.n)) by.set(r.station_no, { ...r, len, codes: (cur?.codes || 0) + 1 });
    else cur.codes++;
  }
  const top = [...by.values()].sort((a, b) => b.len - a.len || b.n - a.n);
  return { total, stations: stations.size, top };
}

async function complaints(env, from, to) {
  const rows = (await env.DB.prepare(`SELECT kind, station_no, answer FROM station_complaints WHERE created_at>=? AND created_at<?`).bind(iso(from), iso(to)).all().catch(() => null))?.results || [];
  const kinds = new Map(), st = new Map();
  for (const r of rows) {
    kinds.set(r.kind, (kinds.get(r.kind) || 0) + 1);
    if (r.station_no) st.set(r.station_no, (st.get(r.station_no) || 0) + 1);
  }
  return { n: rows.length, answered: rows.filter(r => r.answer).length, kinds: [...kinds].sort((a, b) => b[1] - a[1]), repeat: [...st].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]) };
}

const line = r => `• EnerGo ${r.station_no}${r.place ? ' (' + esc(r.place) + ')' : ''}: ${esc(codeName(r.code))}${r.n > 1 ? ' ×' + r.n : ''}, ${r.len >= 60e3 ? hhmm(r.first) + '–' + hhmm(r.last) : hhmm(r.first)}`;

export async function networkDigest(env, now = Date.now()) {
  const w = windows(now);
  const [eN, eY, cN, cY] = [await errors(env, w.nFrom, w.nTo), await errors(env, w.yFrom, w.yTo), await complaints(env, w.nFrom, w.nTo), await complaints(env, w.yFrom, w.yTo)];
  const off = async day => (await env.DB.prepare('SELECT station_no, n FROM station_offline WHERE day=? ORDER BY station_no').bind(day).all().catch(() => null))?.results || [];
  const offY = await off(w.yday), offN = await off(w.today);
  const allday = offY.filter(r => r.n >= 20).map(r => r.station_no);
  const nightHours = Math.max(1, Math.round((w.nTo - w.nFrom) / H));
  // Новое ночью: станции, которые были офлайн большую часть ночи, но вчера не были офлайн весь день.
  const newOff = offN.filter(r => r.n >= Math.max(3, Math.floor(nightHours / 2)) && !allday.includes(r.station_no)).sort((a, b) => b.n - a.n).map(r => r.station_no);
  const tk = (await env.DB.prepare(`SELECT id, title, status, created_at, closed_at FROM tickets WHERE station IS NOT NULL OR title LIKE '[Energo-Tech]%'`).all()).results || [];
  const inWin = (x, a, b) => x && new Date(x).getTime() >= a && new Date(x).getTime() < b;
  const created = tk.filter(t => inWin(t.created_at, w.yFrom, w.nTo));
  const closed = tk.filter(t => t.status === 'closed' && inWin(t.closed_at, w.yFrom, w.nTo));
  const open = tk.filter(t => t.status !== 'closed');

  const out = [`📊 <b>Сеть EnerGo — сводка на ${hhmm(now)}, ${ddmm(now)}</b>`];
  out.push('', `🌙 <b>Ночь (00:00–${hhmm(now)})</b>`);
  if (eN.total) {
    out.push(`Ошибки станций: сигналов ${eN.total}, станций ${eN.stations}`);
    out.push(...eN.top.slice(0, 6).map(line));
    if (eN.top.length > 6) out.push(`• … станций ещё ${eN.top.length - 6}`);
  } else out.push('Ошибок станций нет ✅');
  out.push(newOff.length ? `Ушли в офлайн ночью (вчера работали): EnerGo ${nums(newOff)}` : 'Новых офлайн за ночь нет');
  out.push(`Жалобы клиентов: ${cN.n || 'нет'}${cN.n ? ' — ' + cN.kinds.map(([k, n]) => `${esc(k.toLowerCase())} ${n}`).join(', ') : ''}`);

  out.push('', `📅 <b>Вчера, ${ddmm(w.yFrom + 12 * H)}</b>`);
  if (eY.total) {
    const long = eY.top.filter(r => r.len >= 3 * H);
    out.push(`Ошибки станций: сигналов ${eY.total}, станций ${eY.stations}${long.length ? `; дольше 3 часов — ${long.length}:` : ''}`);
    out.push(...long.slice(0, 8).map(line));
    if (long.length > 8) out.push(`• … станций ещё ${long.length - 8}`);
  } else out.push('Ошибок станций нет ✅');
  if (offY.length) out.push(`Офлайн: весь день — станций ${allday.length} (хронические), часть дня — ${offY.length - allday.length}`);
  out.push(`Жалобы клиентов (колл-центр): ${cY.n || 'нет'}${cY.n ? ' — ' + cY.kinds.map(([k, n]) => `${esc(k.toLowerCase())} ${n}`).join(', ') : ''}`);
  if (cY.repeat.length) out.push(`Повторные жалобы: ${cY.repeat.map(([s, n]) => `EnerGo ${s} ×${n}`).join(', ')}`);

  out.push('', `🛠 <b>Задачи по станциям</b>: новых ${created.length}${created.length ? ' (' + created.map(t => ticketNo(t.id)).join(', ') + ')' : ''}, закрыто ${closed.length}, открыто сейчас ${open.length}`);
  return out.join('\n').slice(0, 4000);
}

/** Отправка в 09:00 (cron 0 4 UTC). Только в NET_DIGEST_CHAT. */
export async function sendNetworkDigest(env, { send }, now = Date.now(), chatId = env.NET_DIGEST_CHAT) {
  if (!chatId) return { skipped: 'no chat' };
  const text = await networkDigest(env, now);
  const r = await send(env, chatId, text, undefined, { kind: 'net_digest' });
  return { ok: !!r?.ok };
}
