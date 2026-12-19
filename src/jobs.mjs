// Разовые поручения боту от Claude (по просьбе Анатолия): строка в D1 bot_jobs, выполняется при ближайшем запросе
// к воркеру (в т.ч. /health) или в cron. Писать в bot_jobs может только тот, у кого есть доступ к базе в Cloudflare.
//   kind 'remind': {chat_id, tg_id, name, author_id, intro, tasks:[{title, description, due_at, priority, note}]}
//     → человек заводится в боте, по каждому пункту создаётся задача, в группу уходит напоминание с отметкой и кнопками.
//   kind 'ask': {tg_id | email, topic, text, days} → запрос в личку и приём ответов в базу знаний (collect.mjs).
import { ensureSchema, iso, ticketNo, createTicket, getTicket } from './db.mjs';
import { ensureMember } from './autotask.mjs';
import { ask } from './collect.mjs';
import { sendNetworkDigest } from './netdigest.mjs';

export const JOBS_SCHEMA = `CREATE TABLE IF NOT EXISTS bot_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, done_at TEXT, result TEXT)`;
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);


// Разовые поручения, заложенные в код (у ключа выкладки нет записи в D1): ставятся в bot_jobs один раз, метка в settings.
export const SEED_JOBS = [
  // 12.12.2026, Анатолий одобрил текст и отправку (тред «Собрать базу знаний CRM колл-центра»).
  { tag: 'ask-alibek-crm-kc-1212', kind: 'ask', payload: { email: 'a.kussainov@energocharge.uz', names: ['алибек', 'alibek', 'kussainov', 'кусаинов'], topic: 'crm-kc', days: 14, text: "Алибек, привет! 👋 Пишу по поручению Анатолия. Мы наполняем базу знаний Service Desk (@EnerGosdbot), по ней бот и колл-центр отвечают клиентам. Вы делали CRM для колл-центра, поэтому просим поделиться всем, что для неё использовали:\n1. ТЗ на CRM (все версии и дополнения).\n2. Базу знаний и скрипты операторов: типовые вопросы и ответы, сценарии разговоров, шаблоны сообщений.\n3. Справочники: категории и статусы обращений, приоритеты и сроки реакции, кому что передавать, коды ошибок станций и что по ним делать.\n4. Данные: поля карточки обращения, интеграции (приложение, support-бот, платёжки, Яндекс), выгрузку обращений без телефонов и имён клиентов.\n5. Инструкции для операторов и всё остальное, что пригодилось (схемы, презентации, видео).\n6. Как CRM получает живые данные и команды по станциям через OCPI: какой сервис, какие запросы уже есть (перезагрузка, старт/стоп, разблокировка коннектора), какие доступы у операторов.\n\nФайлы и ответы присылайте прямо сюда, в этот чат: бот всё сохранит. Файлы больше 20 МБ положите на Google Диск и пришлите ссылку. Если что-то передавать нельзя, просто отметьте. Когда всё отправите, напишите «всё». Получится до среды, 16.12?" } },
  // 14.12.2026, Анатолий: тестовая задача маркетологу Сухробу (нажал /start в @EnerGosdbot 14.12 ~16:27 Ташкент).
  // Кандидаты — последние нажавшие /start; отправка только тому, чьё имя в Telegram похоже на «Сухроб».
  // 16.12.2026, Анатолий выбрал «Да, напомнить» (тред «Собрать базу знаний CRM колл-центра»).
  { tag: 'ask-alibek-crm-kc-remind-1612', kind: 'ask', payload: { email: 'a.kussainov@energocharge.uz', names: ['алибек', 'alibek', 'kussainov', 'кусаинов'], topic: 'crm-kc', days: 14, text: "Алибек, добрый день! 👋 Напоминаю про материалы по CRM колл-центра для базы знаний Service Desk: ТЗ, база знаний и скрипты операторов, справочники, поля и интеграции, OCPI-команды (список был в сообщении 12.12 выше). Пока от вас ничего не пришло. Подскажите, пожалуйста, к какому числу сможете прислать? Можно частями: файлы и ответы присылайте прямо сюда, бот всё сохранит. Когда всё отправите, напишите «всё»." } },
  { tag: 'ask-sukhrob-ai-compare-1412', kind: 'ask', payload: { candidates: [53569783, 727685858, 76241838], expect: ['сухроб', 'suhrob', 'sukhrob', 'сухраб', 'suxrob'], topic: 'test-sukhrob', days: 7,
    doc: { file: 'Sravnenie_komanda_vs_est.pdf', name: 'Сравнение AI-концепции команды и того, что есть.pdf', caption: 'Сравнение: что хочет команда vs что у нас уже есть' },
    text: "Сухроб, привет! 👋 Пишу по поручению Анатолия, это ваша тестовая задача.\n\nНиже файл: сравнение AI-концепции команды EnerGo (AI-03) с тем, что у нас уже есть. По каждой строке там стоит вердикт: «уже есть», «частично», «новое», «не нужно».\n\nЗадача:\n1. Проверьте по каждому пункту, что из этого у нас действительно уже есть, а чего нет.\n2. Отметьте, где вы не согласны с вердиктом, и почему.\n3. Дайте своё заключение: что стоит делать и в каком порядке.\n\nОтвет присылайте прямо сюда, в этот чат: текстом, голосовым или файлом, бот всё сохранит. Когда закончите, напишите «всё»." } },
  // 14.12.2026, Анатолий: «почему в разделе задачи нет задачи у Сухроба» — та же тестовая задача задачей Service Desk.
  { tag: 'ticket-sukhrob-ai-compare-1412', kind: 'ticket', payload: { tg_id: 53569783, name: 'Сухроб', username: 'suhrobgulamjanov', author_id: 465302552, priority: 'P2', due_at: '2026-12-21T13:00:00.000Z', collect: true,
    title: 'Тестовая задача: проверить сравнение AI-концепции команды с тем, что есть, и дать заключение',
    description: 'Файл «Сравнение: что хочет команда vs что у нас уже есть» отправлен ботом в личку 14.12. Проверить по каждому пункту, что уже есть и чего нет; отметить несогласие с вердиктом; дать заключение, что делать и в каком порядке. Ответ — боту в личку, в конце «всё».' } },
  // 14.12.2026, Анатолий согласовал презентацию и написал «отправляй»: теория для Сухроба + задача в «Задачах».
  { tag: 'ask-sukhrob-theory-1412', kind: 'ask', payload: { tg_id: 53569783, check_name: true, topic: 'test-sukhrob', days: 7,
    doc: { file: 'EnerGo_Cifrovye_sistemy_dlya_marketologa.pdf', name: 'EnerGo — цифровые системы для маркетолога.pdf', caption: 'Цифровые системы EnerGo: что уже работает' },
    text: "Сухроб, ещё один материал от Анатолия 📚\n\nНиже презентация «Цифровые системы EnerGo: что уже работает»: сайт, боты, связка ИИ, источники данных и планы. Это теория, чтобы вы видели всю картину.\n\nЗадача: изучите, что у нас уже есть, и предложите, что добавить и как (особенно для маркетинга). Срок — пятница, 18.12, до 18:00.\n\nОтветы и вопросы присылайте сюда же, как и по первой задаче. Когда закончите с обеими, напишите «всё»." } },
  { tag: 'ticket-sukhrob-theory-1412', kind: 'ticket', payload: { tg_id: 53569783, name: 'Сухроб', username: 'suhrobgulamjanov', author_id: 465302552, priority: 'P2', due_at: '2026-12-18T13:00:00.000Z',
    title: 'Изучить презентацию «Цифровые системы EnerGo» и предложить, что добавить и как',
    description: 'Презентация отправлена ботом в личку 14.12 (согласовал Анатолий). Изучить, что уже работает (сайт, боты, ИИ, источники данных, планы), и предложить, что добавить и как, особенно для маркетинга. Ответ — боту в личку.' } },
  // 18.12.2026, Анатолий: EG-0016 (Алибек, «Проверить загрузку продаж») выполнена — закрыть, напоминания снять.
  // Выполнение — 13.12, когда Алибек ответил «11.12 выгрузка была». Без сообщений людям.
  { tag: 'close-eg16-1812', kind: 'close', payload: { ticket_id: 16, actor_id: 465302552, done_at: '2026-12-13T17:26:32.460Z', note: 'Закрыта по подтверждению Анатолия 18.12: выгрузка за 11.12 была. Ежедневную проверку продаж в 9:00 делает сайт.' } },
  // 18.12.2026 09:49 Ташкент, Анатолий в боте: «Закрой эту задачу» (EG-0027) — бот тогда не понял, закрываем.
  { tag: 'close-eg27-1812', kind: 'close', payload: { ticket_id: 27, actor_id: 465302552, note: 'Закрыта по просьбе Анатолия 18.12 («Закрой эту задачу»).' } },
  // 18.12.2026, Анатолий (в группе Алибеку: «можно голосовыми наговорить процессы, он примет»): снова открыть приём
  // материалов у Алибека (закрылся 17.12 его «готово» по другой задаче) и сказать, что голосовые принимаются.
  { tag: 'ask-alibek-voice-1812', kind: 'ask', payload: { email: 'a.kussainov@energocharge.uz', names: ['алибек', 'alibek', 'kussainov', 'кусаинов'], topic: 'crm-kc', days: 14, text: "Алибек, привет! 👋 По процессам для базы знаний Service Desk: не обязательно писать, можно наговорить голосовыми прямо сюда 🎤 Бот распознает речь, покажет текст и сохранит. Если какого-то процесса пока нет, так и скажите: «процесса нет» и как делаете сейчас. Можно частями. Когда закончите, напишите «всё». Приём открыт до 01.01." } },
  // 18.12.2026, Анатолий добавил бота в «EnerGo Operational» (весь офис). Бот подключил её молча как колл-центр (cc) — неверно.
  // Режим office: молчит, запоминает участников, участники подключаются по Start без подтверждения.
  { tag: 'office-operational-1812', kind: 'groupmode', payload: { chat_id: -1002648906335, mode: 'office', department: 'Руководство' } },
  // 18.12 12:44: бот принял «Спроси в группе Operational…» за задачу Анатолия — висящий черновик снять.
  { tag: 'clear-draft-anatoliy-1812', kind: 'clearsession', payload: { tg_id: 465302552 } },
];
async function seedJobs(env) {
  if (!env.PAY_CHAT_ID) return; // только боевой бот (переменная есть лишь в production)
  for (const j of SEED_JOBS) {
    const ins = await env.DB.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)').bind('seed:' + j.tag, iso()).run();
    if (ins.meta.changes) await env.DB.prepare('INSERT INTO bot_jobs(kind,payload,created_at) VALUES(?,?,?)').bind(j.kind, JSON.stringify(j.payload), iso()).run();
  }
}

export async function runJobs(env, { send, fmt }) {
  await ensureSchema(env);
  await env.DB.prepare(JOBS_SCHEMA).run();
  await seedJobs(env);
  const jobs = (await env.DB.prepare('SELECT * FROM bot_jobs WHERE done_at IS NULL ORDER BY id LIMIT 10').all()).results || [];
  for (const j of jobs) {
    // not_before (ISO): поручение ждёт своего времени (напр. разовая сводка сети в 09:30).
    const nb = (() => { try { return JSON.parse(j.payload).not_before; } catch { return null; } })();
    if (nb && Date.now() < Date.parse(nb)) continue;
    // Сначала помечаем, чтобы параллельный запрос не выполнил второй раз.
    const lock = await env.DB.prepare('UPDATE bot_jobs SET done_at=? WHERE id=? AND done_at IS NULL').bind(iso(), j.id).run();
    if (!lock.meta.changes) continue;
    let result;
    try { result = j.kind === 'remind' ? await remind(env, JSON.parse(j.payload), { send, fmt }) : j.kind === 'cleanup' ? await cleanup(env, JSON.parse(j.payload)) : j.kind === 'task' ? await task(env, JSON.parse(j.payload), { send, fmt }) : j.kind === 'ask' ? await ask(env, JSON.parse(j.payload), { send }) : j.kind === 'ticket' ? await ticketFor(env, JSON.parse(j.payload)) : j.kind === 'post' ? await post(env, JSON.parse(j.payload), { send }) : j.kind === 'groupmode' ? await groupMode(env, JSON.parse(j.payload)) : j.kind === 'clearsession' ? await env.DB.prepare("DELETE FROM sessions WHERE tg_id=? AND kind='draft'").bind(JSON.parse(j.payload).tg_id).run().then(r => ({ cleared: r.meta.changes })) : j.kind === 'close' ? await closeTicket(env, JSON.parse(j.payload)) : j.kind === 'netdigest' ? await sendNetworkDigest(env, { send }, Date.now(), env.NET_DIGEST_CHAT) : { error: 'unknown kind' }; }
    catch (e) { result = { error: String(e?.message || e).slice(0, 200) }; }
    await env.DB.prepare('UPDATE bot_jobs SET result=? WHERE id=?').bind(JSON.stringify(result).slice(0, 2000), j.id).run();
    // Итог запроса материалов виден и без доступа к D1: KV сайта desk:jobres:<id> (30 дней).
    if ((j.kind === 'ask' || j.kind === 'ticket') && env.SITE_DATA) await env.SITE_DATA.put('desk:jobres:' + j.id, JSON.stringify({ at: iso(), ...result }), { expirationTtl: 30 * 86400 }).catch(() => {});
  }
  return jobs.length;
}

// kind 'ticket': {tg_id, name, username, title, description, due_at, priority, author_id, collect:true} — задача в базе Service Desk
// (видна на сайте в «Задачах») без сообщений: само поручение человек уже получил (напр. запросом 'ask').
// collect:true — задача привязана к приёму ответов: первый ответ → «В работе», «всё» → «На проверке» (collect.mjs).
async function ticketFor(env, p) {
  const who = await ensureMember(env, { id: Number(p.tg_id), first_name: p.name, username: p.username });
  const id = await createTicket(env, { title: p.title, description: p.description || 'Уточнит исполнитель', priority: p.priority || 'P2', due_at: p.due_at, author_id: p.author_id, assignee_id: who.tg_id, source_text: p.source || null });
  if (p.collect) await env.DB.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind('collect_ticket:' + who.tg_id, String(id)).run();
  return { ok: true, ticket: id, assignee: who.full_name };
}

// kind 'task': {chat_id, msg_id, author_id, assignee_id, title, source_text, priority} — задача из сообщения группы,
// которое бот не увидел (не был админом): карточка в группе с кнопками срока, исполнителю в личку.
async function task(env, p, { send, fmt }) {
  const { recordTask } = await import('./autotask.mjs');
  const { notifyAssignee } = await import('./bot.mjs');
  const { getUser } = await import('./db.mjs');
  const { dueChoice } = await import('./rules.mjs');
  const a = await getUser(env, p.assignee_id);
  const due = p.due_at || dueChoice('d3');
  const d = { title: p.title, description: p.description || 'Уточнит исполнитель: что считать готовым', priority: p.priority || 'P2', due_at: due, due_explicit: !!p.due_at, dueText: p.due_at ? fmt(due) : '❓ не указан', author_id: p.author_id, assignee_id: a.tg_id, source_text: p.source_text || null, source_lang: 'ru' };
  const id = await recordTask(env, p.chat_id, p.msg_id, d, a, { send, notifyAssignee });
  return { ok: true, ticket: id };
}

// kind 'cleanup': {chat_id, from, to, keep:[]} — удалить СВОИ сообщения бота в группе в диапазоне id (по просьбе Анатолия).
// Чужие сообщения не трогаем: своё сообщение бот узнаёт по ответу Telegram на правку (чужое «can't be edited»).
async function cleanup(env, p) {
  const { tg } = await import('./bot.mjs');
  const keep = new Set((p.keep || []).map(Number)), deleted = [], batch = 35;
  let id = p.from;
  for (; id <= p.to && id < p.from + batch; id++) {
    if (keep.has(id)) continue;
    const r = await tg(env, 'editMessageReplyMarkup', { chat_id: p.chat_id, message_id: id, reply_markup: { inline_keyboard: [] } }).catch(() => null);
    const own = r?.ok || /not modified/i.test(r?.description || '');
    if (own) { const d = await tg(env, 'deleteMessage', { chat_id: p.chat_id, message_id: id }).catch(() => null); if (d?.ok) deleted.push(id); }
  }
  if (id <= p.to) await env.DB.prepare('INSERT INTO bot_jobs(kind,payload,created_at) VALUES(?,?,?)').bind('cleanup', JSON.stringify({ ...p, from: id }), iso()).run();
  return { deleted, next: id <= p.to ? id : null };
}

async function groupMode(env, p) {
  const r = await env.DB.prepare('UPDATE tg_groups SET mode=?, auto=0, allday=0, department=COALESCE(?, department) WHERE chat_id=?').bind(p.mode, p.department || null, p.chat_id).run();
  return { ok: !!r.meta.changes, chat_id: p.chat_id, mode: p.mode };
}

/** Тихо закрыть задачу по решению Анатолия: статус «Закрыта», время выполнения для таймеров, запись в журнал. */
async function closeTicket(env, p) {
  const now = iso();
  const r = await env.DB.prepare("UPDATE tickets SET status='closed', closed_at=?, updated_at=?, done_at=COALESCE(done_at, ?), accepted_at=COALESCE(accepted_at, ?) WHERE id=? AND status!='closed'")
    .bind(now, now, p.done_at || now, p.done_at || now, p.ticket_id).run();
  if (r.meta.changes) await env.DB.prepare('INSERT INTO events(ticket_id,actor_id,event_type,detail,created_at) VALUES(?,?,?,?,?)').bind(p.ticket_id, p.actor_id, 'accept', p.note || '', now).run();
  return { closed: !!r.meta.changes, ticket: ticketNo(p.ticket_id) };
}

/** Разовое объявление в рабочую группу (по просьбе Анатолия). В тихие группы (клиенты, колл-центр, Energo-Tech) — никогда. */
async function post(env, p, { send }) {
  const g = await env.DB.prepare('SELECT mode, active FROM tg_groups WHERE chat_id=?').bind(p.chat_id).first();
  if (!g || !g.active || g.mode) return { error: 'группа не рабочая или тихая — не пишу' };
  const r = await send(env, p.chat_id, p.text, undefined, { kind: 'announce' });
  return { ok: r?.ok !== false, message_id: r?.result?.message_id || null };
}

async function remind(env, p, { send, fmt }) {
  const who = await ensureMember(env, { id: p.tg_id, first_name: p.name });
  const ids = [];
  for (const t of p.tasks) {
    const id = await createTicket(env, { title: t.title, description: t.description || 'Уточнит исполнитель', priority: t.priority || 'P2', due_at: t.due_at, author_id: p.author_id, assignee_id: who.tg_id, source_text: t.source || null });
    await env.DB.prepare('UPDATE tickets SET group_id=? WHERE id=?').bind(p.chat_id, id).run();
    ids.push(id);
  }
  const lines = [];
  for (let i = 0; i < ids.length; i++) {
    const t = await getTicket(env, ids[i]), src = p.tasks[i];
    lines.push(`${i + 1}. <b>${ticketNo(t.id)}</b> · ${esc(t.title)}\n    Срок: ${fmt(t.due_at)}${src.note ? ` · ${esc(src.note)}` : ''}`);
  }
  const text = `🔔 <a href="tg://user?id=${Number(p.tg_id)}">${esc(p.name)}</a>, ${esc(p.intro || 'напоминание по задачам')}\n\n${lines.join('\n')}\n\nНажмите «Принял» под задачей, когда начнёте, и «Сдать», когда закончите. Чтобы задачи приходили и в личку, один раз нажмите Start в @${esc(env.BOT_USERNAME || '')}.`;
  const kb = { inline_keyboard: ids.map(id => [{ text: `▶️ Принял ${ticketNo(id)}`, callback_data: `t:${id}:take` }, { text: `✅ Сдать ${ticketNo(id)}`, callback_data: `t:${id}:review` }]) };
  const r = await send(env, p.chat_id, text, kb, { kind: 'remind_group' });
  return { ok: !!r?.ok, tickets: ids, message_id: r?.result?.message_id || null, error: r?.ok ? null : r?.description };
}
