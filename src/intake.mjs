// Группа «EnerGo - прочие заявки» (Анатолий 09.12.2026): заявки сразу принимать и передавать коллегам в работу.
// Режим 'intake': в группу бот НИЧЕГО не пишет; каждая заявка → задача в личку по маршруту:
//   станция (не работает / заряд не идёт / не завершить) → Алибек (диагностика) → Озод;  приложение → Алибек;
//   возврат, баланс, парковка, прочее → Асадбек.
// Сообщения одного автора подряд за 10 минут — одна заявка (дописываются в задачу). Ответ сотрудника reply'ем → в историю задачи.
import { iso, createTicket, getTicket, addEvent, ticketNo } from './db.mjs';
import { person, statusDigest } from './tech.mjs';
import { mask, complaintKind } from './learn.mjs';
import { isStaff } from './teamdir.mjs';

const H = 3600e3;
const ST = /(?:EnerGo|Energo|Энерго|ЭнерГо|ЭЗС)\s*[-№#]?\s*(\d{1,3})/i;
export const INTAKE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS intake_msgs (chat_id INTEGER NOT NULL, msg_id INTEGER NOT NULL, ticket_id INTEGER, from_id INTEGER, created_at TEXT NOT NULL, PRIMARY KEY(chat_id, msg_id))`,
  // Заявки на установку станций (Анатолий 09.12: «смотреть, кто забирает; позже CRM»): задачи не ставим, фиксируем кто взял, когда, итог.
  `CREATE TABLE IF NOT EXISTS intake_leads (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, msg_id INTEGER NOT NULL, from_id INTEGER, summary TEXT NOT NULL,
    taken_by TEXT, taken_tg INTEGER, taken_at TEXT, result TEXT, result_at TEXT, created_at TEXT NOT NULL, UNIQUE(chat_id, msg_id))`,
];
export const isInstallLead = t => /установ|поставить\s+(?:зарядн|станц)|подключ\w*\s+(?:к\s+)?(?:сет|energo)|франшиз|партнёрств|партнерств|аренд\w*\s+мест|o['‘ʻ`]?rnat|zaryadka\s+qo['‘ʻ`]?y|hamkor/i.test(String(t || ''));

export function routeOf(kind) {
  if (['Станция не работает', 'Заряд не идёт', 'Не завершить заряд / коннектор'].includes(kind)) return { to: 'alibek', next: 'ozod', pr: 'P1' };
  if (kind === 'Приложение') return { to: 'alibek', pr: 'P2' };
  return { to: 'asad', pr: 'P2' };
}

export async function onIntakeMessage(env, msg, deps, now = Date.now()) {
  const raw = (msg.text || msg.caption || '').trim();
  const voice = msg.voice || msg.audio;
  const media = voice ? '🎤 голосовое' : msg.photo ? '📷 фото' : msg.video ? '🎬 видео' : msg.document ? '📎 файл' : '';
  if (!raw && !media) return false;
  const text = mask(raw) + (media ? (raw ? `\n[${media}]` : `[${media}]`) : '');
  const chat = msg.chat.id;
  const link = msg.chat.username ? `https://t.me/${msg.chat.username}/${msg.message_id}` : `https://t.me/c/${String(chat).replace(/^-100/, '')}/${msg.message_id}`;
  const staff = msg.from?.id ? await isStaff(env, msg.from.id) && !!(await env.DB.prepare("SELECT 1 FROM users WHERE tg_id=? AND role!='pending'").bind(msg.from.id).first()) : false;
  // Ответ (reply) на заявку → в историю её задачи.
  const rid = msg.reply_to_message?.message_id;
  if (rid) {
    const lead = await env.DB.prepare('SELECT id, taken_by FROM intake_leads WHERE chat_id=? AND msg_id=?').bind(chat, rid).first();
    if (lead) {
      if (!staff) { await env.DB.prepare("UPDATE intake_leads SET summary=substr(summary || ' | ' || ?, 1, 1500) WHERE id=?").bind(text, lead.id).run(); return true; }
      const who = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ').slice(0, 40);
      if (!lead.taken_by) await env.DB.prepare('UPDATE intake_leads SET taken_by=?, taken_tg=?, taken_at=? WHERE id=?').bind(who, msg.from.id, iso(now), lead.id).run();
      await env.DB.prepare('UPDATE intake_leads SET result=?, result_at=? WHERE id=?').bind(text.slice(0, 500), iso(now), lead.id).run();
      return true;
    }
    const r = await env.DB.prepare('SELECT ticket_id FROM intake_msgs WHERE chat_id=? AND msg_id=?').bind(chat, rid).first();
    if (r?.ticket_id) {
      const t = await getTicket(env, r.ticket_id);
      await addEvent(env, r.ticket_id, staff ? msg.from.id : t.author_id, 'note', `Группа «прочие заявки»${staff ? '' : ' (не сотрудник)'}: ${text}`.slice(0, 1000));
      await env.DB.prepare('INSERT OR IGNORE INTO intake_msgs VALUES(?,?,?,?,?)').bind(chat, msg.message_id, r.ticket_id, msg.from?.id || null, iso(now)).run();
      return true;
    }
    if (staff) return false; // сотрудник отвечает на что-то другое — не заявка
  }
  if (staff && raw.length < 25 && !media) return false; // короткие реплики сотрудников («ок», «смотрю») — не заявки
  // Продолжение заявки того же автора (10 мин) → дописать.
  const prev = await env.DB.prepare('SELECT ticket_id FROM intake_msgs WHERE chat_id=? AND from_id=? AND created_at>=? AND ticket_id IS NOT NULL ORDER BY created_at DESC LIMIT 1').bind(chat, msg.from?.id || 0, iso(now - 10 * 60e3)).first();
  if (prev?.ticket_id) {
    const t = await getTicket(env, prev.ticket_id);
    if (t && t.status !== 'closed') {
      await addEvent(env, t.id, t.author_id, 'note', `Дополнение к заявке: ${text}\n${link}`.slice(0, 1000));
      await env.DB.prepare('INSERT OR IGNORE INTO intake_msgs VALUES(?,?,?,?,?)').bind(chat, msg.message_id, t.id, msg.from?.id || null, iso(now)).run();
      return true;
    }
  }
  if (raw.length < 10 && !media) return false;
  if (!staff && isInstallLead(raw)) {
    await env.DB.prepare('INSERT OR IGNORE INTO intake_leads(chat_id,msg_id,from_id,summary,created_at) VALUES(?,?,?,?,?)').bind(chat, msg.message_id, msg.from?.id || null, (text + '\n' + link).slice(0, 1500), iso(now)).run();
    return { lead: true };
  }
  const day = await env.DB.prepare("SELECT COUNT(*) n FROM tickets WHERE title LIKE '[Заявка]%' AND created_at>=?").bind(iso(now - 24 * H)).first();
  if ((day?.n || 0) >= Number(env.INTAKE_MAX_DAY || 40)) return false;
  const kind = /возврат|вернуть\s*(деньги|средств)|qaytar/i.test(raw) ? 'Возврат' : complaintKind(raw);
  const st = raw.match(ST);
  const r = routeOf(kind);
  const alibek = await person(env, /алибек|alibek/i), ozod = await person(env, /озод|ozod/i);
  const asad = await person(env, /асад|asad/i), viktor = await person(env, /виктор|victor|viktor/i);
  const pick = k => ({ alibek, ozod, asad })[k];
  const to = pick(r.to) || asad || alibek;
  if (!to) return false;
  const author = (to === asad ? viktor : asad) || viktor || to;
  const station = st ? 'EnerGo ' + st[1] : null;
  const digest = st ? await statusDigest(env, +st[1], now).catch(() => '') : '';
  const first = text.split('\n')[0].replace(/\s+/g, ' ').slice(0, 70);
  const id = await createTicket(env, {
    title: `[Заявка] ${station ? station + ': ' : ''}${kind === 'Прочее' ? first : kind}`.slice(0, 120),
    description: `Из группы «EnerGo - прочие заявки»${msg.from?.first_name && staff ? ', от ' + msg.from.first_name : ''}:\n${text}\n${link}${digest ? '\n' + digest : ''}`.slice(0, 1500),
    priority: r.pr, due_at: iso(now + (r.pr === 'P1' ? 4 : 24) * H), author_id: author.tg_id, assignee_id: to.tg_id, station,
    next_assignee: r.next && ozod && ozod.tg_id !== to.tg_id ? ozod.tg_id : null,
  });
  await env.DB.prepare('INSERT OR IGNORE INTO intake_msgs VALUES(?,?,?,?,?)').bind(chat, msg.message_id, id, msg.from?.id || null, iso(now)).run();
  await deps.notifyAssignee(env, await getTicket(env, id), author.tg_id, '📥 Новая заявка из группы «прочие заявки»');
  return { created: id, no: ticketNo(id) };
}
