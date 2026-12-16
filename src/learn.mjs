// База проблем станций (Анатолий 09.12.2026: «за неделю Service Desk должен обучиться, собрать базу проблем;
// отрабатывать именно по проблемам станций; фиксировать группу с колл-центром»).
// Источники: жалобы из группы колл-центра (бот молча читает), статусы Energo-Tech (tech.mjs), закрытые задачи по станциям.
// Персональные данные клиентов (имена, телефоны, номера авто и карт) не сохраняются: текст чистится до записи.
import { iso } from './db.mjs';

export const LEARN_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS station_complaints (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, msg_id INTEGER NOT NULL,
    station_no INTEGER, kind TEXT NOT NULL, summary TEXT, answer TEXT, answered_by TEXT, created_at TEXT NOT NULL, UNIQUE(chat_id, msg_id))`,
  `CREATE INDEX IF NOT EXISTS station_complaints_st ON station_complaints(station_no, created_at)`,
  `CREATE TABLE IF NOT EXISTS station_fixes (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id INTEGER UNIQUE, station_no INTEGER NOT NULL,
    problem TEXT NOT NULL, diagnosis TEXT, fix TEXT, closed_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS bot_settings (k TEXT PRIMARY KEY, v TEXT, at TEXT NOT NULL)`,
  // Анатолий 09.12: учиться на ответах сотрудников EnerGo (Алибек, Тимран и др.); заявки пишут операторы Top Contact.
  `CREATE TABLE IF NOT EXISTS cc_operators (tg_id INTEGER PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS complaint_answers (id INTEGER PRIMARY KEY AUTOINCREMENT, complaint_id INTEGER NOT NULL, chat_id INTEGER NOT NULL,
    msg_id INTEGER NOT NULL, tg_id INTEGER, who TEXT, text TEXT NOT NULL, staff INTEGER NOT NULL, linked TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(chat_id, msg_id))`,
  `CREATE INDEX IF NOT EXISTS complaint_answers_c ON complaint_answers(complaint_id)`,
];
const H = 3600e3;
const ST = '(?:EnerGo|Energo|Энерго|ЭнерГо|ЭЗС)\\s*[-№#]?\\s*(\\d{1,3})';
const esc = x => String(x ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

/** Убрать персональные данные клиента: телефоны, карты, номера авто, ФИО/имя из полей формы, ID пользователей. */
export function mask(text) {
  return String(text || '')
    .replace(/\*?\s*(ФИО?|Ф\.И\.О\.?|Имя|Клиент|ФИ)\s*[:\-]?\s*\*?\s*[A-Za-zА-Яа-яЁёЎўҚқҒғҲҳ'ʻ`’.\- ]{2,40}?(?=\s*\*|\s+(Контакт|Номер|Тип|Вид|Тел|Пользователь|Регистр)|\n|$)/gi, '$1: [скрыто]')
    .replace(/\+?\d[\d\s\-()]{7,}\d/g, '[тел]')
    .replace(/\b\d{4}[\s-]?\d{2}\*{2,}[\s-]?\*{0,4}\d{2,4}\b|\b\d{16}\b/g, '[карта]')
    .replace(/\b\d{2}\s?[A-Za-z]\s?\d{3}\s?[A-Za-z]{2}\b|\b\d{2}\s?\d{3}\s?[A-Za-z]{3}\b/g, '[авто]')
    .replace(/(userId|Идентификатор|id)\s*[:=]\s*"?[A-Za-z0-9_-]{12,}"?/gi, '$1: [id]')
    .replace(/@[A-Za-z0-9_]{4,}/g, m => /energo|bot$/i.test(m) ? m : '@[ник]')
    .replace(/\s+/g, ' ').trim();
}

// Тип жалобы (как в форме колл-центра) — сверка 09.12.
export function complaintKind(t) {
  const s = String(t || '');
  if (/станция не работает|не работает станц|оффлайн|offline|не в сети|отключен/i.test(s)) return 'Станция не работает';
  if (/не\s*(могу|может|получается)?\s*заверш|кнопка\s*«?заверш|не\s*отсоедин|вытащ|не\s*выним/i.test(s)) return 'Не завершить заряд / коннектор';
  if (/заряд\s*не\s*ид|не\s*начина|не\s*заряжа|активный заказ|зарядка\s*не\s*(идет|идёт|началась)|прерыва|срыва/i.test(s)) return 'Заряд не идёт';
  if (/возврат|вернуть\s*(деньги|средств)/i.test(s)) return 'Возврат';
  if (/баланс|пополн|списал|списани|абонемент/i.test(s)) return 'Баланс и оплата';
  if (/парков|занял|занят/i.test(s)) return 'Парковка занята';
  if (/приложени|не\s*могу\s*войти|смс|sms|что-то пошло не так|карта не/i.test(s)) return 'Приложение';
  return 'Прочее';
}

/** Заявка колл-центра (форма «Тип обращения … Номер локации … Суть обращения …» или «Заявка: …»). Иначе null. */
export function parseComplaint(text) {
  const s = String(text || '');
  if (!/Тип обращения|Вид обращени|Суть обращения|Заявка\s*:|Номер локации/i.test(s)) return null;
  const st = s.match(new RegExp('(?:Номер локации|Станция|Адрес локации)\\s*:?\\s*\\*?\\s*«?' + ST, 'i')) || s.match(new RegExp(ST, 'i'));
  const body = s.match(/(?:Суть обращения|Детали|Описание)\s*:?\s*\*?\s*([\s\S]{3,600})/i)?.[1] || s;
  return { station_no: st ? +st[1] : null, kind: complaintKind(s), summary: mask(body).slice(0, 300) };
}

export async function isEmployee(env, id) {
  if (!id) return false;
  const u = await env.DB.prepare("SELECT 1 FROM users WHERE tg_id=? AND role!='pending'").bind(id).first().catch(() => null);
  if (u) return true;
  const { dirPerson } = await import('./teamdir.mjs');
  return !!(await dirPerson(env, id));
}

/** Оператор Top Contact? Тот, кто присылает заявки, или подписан «top contact». */
export async function isOperator(env, from) {
  const name = [from?.first_name, from?.last_name, from?.username].filter(Boolean).join(' ');
  if (/top\s*-?contact|топ\s*-?контакт/i.test(name)) return true;
  if (!from?.id) return false;
  const r = await env.DB.prepare('SELECT n FROM cc_operators WHERE tg_id=?').bind(from.id).first();
  return !!r;
}

/** Сообщение группы колл-центра. Ничего не отвечает.
 *  Заявка оператора → запись. Ответ сотрудника EnerGo (reply на заявку или сообщение с номером станции) → пара «заявка → ответ» для обучения.
 *  Ответы операторов сохраняются отдельно с staff=0 и в «как отвечали» не идут. */
export async function onCcMessage(env, msg, now = Date.now(), deps = null) {
  const text = msg.text || msg.caption || '';
  const c = parseComplaint(text);
  if (c) {
    const ins = await env.DB.prepare('INSERT OR IGNORE INTO station_complaints(chat_id,msg_id,station_no,kind,summary,created_at) VALUES(?,?,?,?,?,?)')
      .bind(msg.chat.id, msg.message_id, c.station_no, c.kind, c.summary, iso(now)).run();
    if (ins.meta?.changes && deps?.send) {
      const { matchComplaint } = await import('./ccmatch.mjs');
      await matchComplaint(env, msg, ins.meta.last_row_id, c, deps, now).catch(e => console.error('ccmatch', e?.stack || e));
    }
    if (msg.from?.id && !msg.from.is_bot) await env.DB.prepare('INSERT INTO cc_operators(tg_id,n,at) VALUES(?,1,?) ON CONFLICT(tg_id) DO UPDATE SET n=n+1, at=excluded.at').bind(msg.from.id, iso(now)).run();
    return true;
  }
  if (text.trim().length < 3 || msg.from?.is_bot) return false;
  let row = null, linked = 'reply';
  const rid = msg.reply_to_message?.message_id;
  if (rid) row = await env.DB.prepare('SELECT id, answer, answered_by FROM station_complaints WHERE chat_id=? AND msg_id=?').bind(msg.chat.id, rid).first();
  if (!row && !rid) {
    // Ответ без reply: «EnerGo 22 перезагрузили» → последняя заявка по этой станции за 24 ч
    const st = text.match(new RegExp(ST, 'i'));
    if (st) {
      row = await env.DB.prepare('SELECT id, answer, answered_by FROM station_complaints WHERE chat_id=? AND station_no=? AND created_at>=? ORDER BY created_at DESC LIMIT 1')
        .bind(msg.chat.id, +st[1], iso(now - 24 * H)).first();
      linked = 'station';
    }
  }
  if (!row) return false;
  // 11.12: заявки шлёт бот-форма, поэтому «не оператор» ≠ сотрудник. Сотрудник = подтверждён в боте или есть в справочнике сайта.
  const staff = !(await isOperator(env, msg.from)) && await isEmployee(env, msg.from?.id);
  const who = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ').slice(0, 40);
  const t = mask(text).slice(0, 800);
  await env.DB.prepare('INSERT OR IGNORE INTO complaint_answers(complaint_id,chat_id,msg_id,tg_id,who,text,staff,linked,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .bind(row.id, msg.chat.id, msg.message_id, msg.from?.id || null, who, t, staff ? 1 : 0, linked, iso(now)).run();
  if (staff) {
    const ans = ((row.answer ? row.answer + ' | ' : '') + t).slice(-800);
    await env.DB.prepare('UPDATE station_complaints SET answer=?, answered_by=COALESCE(answered_by, ?) WHERE id=?').bind(ans, who, row.id).run();
  }
  return true;
}

/** Чему бот научился: ответы сотрудников EnerGo по типам заявок за период. */
export async function answerStats(env, sinceIso) {
  const by = (await env.DB.prepare(`SELECT a.who, COUNT(*) n FROM complaint_answers a WHERE a.staff=1 AND a.created_at>=? GROUP BY a.who ORDER BY n DESC`).bind(sinceIso).all()).results || [];
  const kinds = (await env.DB.prepare(`SELECT c.kind, COUNT(DISTINCT c.id) n, COUNT(DISTINCT a.complaint_id) answered FROM station_complaints c
    LEFT JOIN complaint_answers a ON a.complaint_id=c.id AND a.staff=1 WHERE c.created_at>=? GROUP BY c.kind ORDER BY n DESC`).bind(sinceIso).all()).results || [];
  return { by, kinds };
}

/** Задачу по станции приняли → «проблема → диагноз → что сделали» в базу (самообучение). */
export async function recordFix(env, t) {
  const no = +String(t?.station || '').match(/(\d+)/)?.[1] || 0;
  if (!no || t.status !== 'closed') return false;
  const ev = (await env.DB.prepare("SELECT event_type, detail FROM events WHERE ticket_id=? AND event_type IN ('handoff','review','note','station_status') ORDER BY id").bind(t.id).all()).results || [];
  const diag = ev.filter(e => e.event_type === 'handoff' && /:/.test(e.detail)).map(e => e.detail.replace(/^[^:]*:\s*/, '')).join(' | ');
  const fix = ev.filter(e => ['review', 'note'].includes(e.event_type) && e.detail).map(e => e.detail).join(' | ');
  await env.DB.prepare('INSERT OR REPLACE INTO station_fixes(ticket_id,station_no,problem,diagnosis,fix,closed_at) VALUES(?,?,?,?,?,?)')
    .bind(t.id, no, String(t.title).replace(/^\[Energo-Tech\]\s*/, '').slice(0, 200), mask(diag).slice(0, 600) || null, mask(fix).slice(0, 600) || null, t.closed_at || iso()).run();
  return true;
}

// Что делать по типу жалобы (kb/kc-faq.md; подтверждают владельцы разделов).
export const COMPLAINT_TIPS = {
  'Станция не работает': 'проверить аварийную кнопку (повернуть против часовой), свет на локации; удалённая перезагрузка — Алибек; выезд — Озод',
  'Заряд не идёт': 'приложение EnerGo (не TokBor), аварийная кнопка; 2 500 сум вернутся сами до 5 мин; видео → Алибеку, перезагрузка',
  'Не завершить заряд / коннектор': '«Стоп» на станции или сессия на карте в приложении; коннектор — зажать кнопку тонким предметом, верхняя кнопка, тянуть',
  'Возврат': 'хватит автовозврата 2 500 сум; иначе письменное заявление → Милана',
  'Баланс и оплата': 'выписка через support-бот, операции смотрит Алибек; списание Atmos — в поддержку Atmos',
  'Парковка занята': 'готового ответа нет — нужно решение Озода/Асадбека',
  'Приложение': 'обновить или переустановить; пароль — закрыть приложение полностью; скрин → Алибеку',
};

/** Карточка станции: что с ней было и чем чинили. Для руководителей в личке бота: «EnerGo 44». */
export async function stationReport(env, no, now = Date.now(), { ruleFor } = {}) {
  const d7 = iso(now - 7 * 864e5), d30 = iso(now - 30 * 864e5), d90 = iso(now - 90 * 864e5);
  const faults = (await env.DB.prepare(`SELECT COALESCE(vendor_code, error_code) AS code, COUNT(*) AS n, MAX(ts) AS last FROM station_events
    WHERE station_no=? AND ts>=? GROUP BY code ORDER BY n DESC LIMIT 6`).bind(no, d30).all()).results || [];
  const f7 = await env.DB.prepare('SELECT COUNT(*) AS n FROM station_events WHERE station_no=? AND ts>=?').bind(no, d7).first();
  const comp = (await env.DB.prepare(`SELECT kind, COUNT(*) AS n FROM station_complaints WHERE station_no=? AND created_at>=? GROUP BY kind ORDER BY n DESC`).bind(no, d90).all()).results || [];
  const compAll = await env.DB.prepare('SELECT COUNT(*) AS n FROM station_complaints WHERE station_no=?').bind(no).first();
  const lastAns = (await env.DB.prepare(`SELECT kind, summary, answer, created_at FROM station_complaints WHERE station_no=? AND answer IS NOT NULL ORDER BY created_at DESC LIMIT 3`).bind(no).all()).results || [];
  const open = (await env.DB.prepare(`SELECT id, title, status FROM tickets WHERE station=? AND status<>'closed' ORDER BY id DESC LIMIT 5`).bind('EnerGo ' + no).all()).results || [];
  const fixes = (await env.DB.prepare(`SELECT problem, diagnosis, fix, closed_at FROM station_fixes WHERE station_no=? ORDER BY closed_at DESC LIMIT 3`).bind(no).all()).results || [];
  const day = x => new Date(new Date(x).getTime() + 5 * H).toISOString().slice(0, 10);
  const out = [`🔌 <b>EnerGo ${no}</b>`];
  out.push(faults.length ? `\n⚡ Ошибки за 30 дней (за 7 дней: ${f7?.n || 0}):\n` + faults.map(f => {
    const r = ruleFor ? ruleFor({ vendor_code: f.code, error_code: f.code }) : null;
    return `• ${esc(f.code)} ×${f.n}, последняя ${day(f.last)}${r ? ` — ${esc(r.why)}` : ''}`;
  }).join('\n') : '\n⚡ Ошибок Energo-Tech за 30 дней нет.');
  out.push(comp.length ? `\n📞 Жалобы за 90 дней (всего в базе ${compAll?.n || 0}):\n` + comp.map(c => `• ${esc(c.kind)}: ${c.n}${COMPLAINT_TIPS[c.kind] ? ` — ${esc(COMPLAINT_TIPS[c.kind])}` : ''}`).join('\n') : `\n📞 Жалоб за 90 дней нет${compAll?.n ? ` (всего в базе ${compAll.n})` : ''}.`);
  if (lastAns.length) out.push('\n💬 Как отвечали раньше:\n' + lastAns.map(a => `• ${day(a.created_at)} ${esc(a.kind)}: ${esc(String(a.answer).slice(0, 160))}`).join('\n'));
  if (fixes.length) out.push('\n🛠 Чем чинили:\n' + fixes.map(f => `• ${day(f.closed_at)} ${esc(f.problem)}${f.diagnosis ? ` — диагноз: ${esc(f.diagnosis.slice(0, 140))}` : ''}${f.fix ? ` — сделано: ${esc(f.fix.slice(0, 140))}` : ''}`).join('\n'));
  out.push(open.length ? '\n📋 Открытые задачи:\n' + open.map(t => `• EG-${String(t.id).padStart(4, '0')} ${esc(t.title)}`).join('\n') : '\n📋 Открытых задач по станции нет.');
  return out.join('\n');
}

/** Топ проблемных станций за период — для сводок и итога недели. */
export async function problemTop(env, days = 30, now = Date.now()) {
  const since = iso(now - days * 864e5);
  const f = (await env.DB.prepare(`SELECT station_no, COUNT(*) AS n FROM station_events WHERE ts>=? AND station_no IS NOT NULL GROUP BY station_no`).bind(since).all()).results || [];
  const c = (await env.DB.prepare(`SELECT station_no, COUNT(*) AS n FROM station_complaints WHERE created_at>=? AND station_no IS NOT NULL GROUP BY station_no`).bind(since).all()).results || [];
  const m = new Map();
  for (const r of f) m.set(r.station_no, { st: r.station_no, faults: r.n, complaints: 0 });
  for (const r of c) m.set(r.station_no, { ...(m.get(r.station_no) || { st: r.station_no, faults: 0 }), complaints: r.n });
  return [...m.values()].sort((a, b) => b.complaints * 20 + b.faults - (a.complaints * 20 + a.faults)).slice(0, 10);
}

// Подключение группы колл-центра: следующий вход бота в группу (в течение 6 часов) — в тихом режиме cc.
export async function takeJoinMode(env, now = Date.now()) {
  const r = await env.DB.prepare("SELECT v, at FROM bot_settings WHERE k='next_join_mode'").first().catch(() => null);
  if (!r || now - new Date(r.at).getTime() > 6 * H) return null;
  await env.DB.prepare("DELETE FROM bot_settings WHERE k='next_join_mode'").run();
  return r.v;
}
export const isCcTitle = title => /колл?.?центр|call.?cent|top.?contact|поддержк|support|обращени/i.test(String(title || ''));
