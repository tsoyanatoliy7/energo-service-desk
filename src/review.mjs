// Сдача работы с проверкой ИИ (пожелание Виктора в опросе 07.12.2026):
//   исполнитель сдаёт результат → бот проверяет, пишет замечания и «Альтернативный взгляд» →
//   [✏️ Доработаю] — следующая сдача уходит постановщику вместе с замечаниями бота;
//   [📤 Сдать как есть] — задача уходит постановщику с пометкой: что бот предложил и от чего отказались.
//   Принимает тот, кто ставил (решение Анатолия 07.12); не ответил 24 ч — напоминание, 48 ч — эскалация Виктору (cron).
// Просрочено → без причины не сдать: «По EG-0042 причина: …».
import { iso, ticketNo, getTicket, applyAction, addEvent } from './db.mjs';
import { readDir } from './teamdir.mjs';
import { dur } from './timers.mjs';
import { canReview } from './db.mjs';
/** Перенаправить задачу (18.12): постановщик, админ/директор, руководитель отдела исполнителя, или сам исполнитель-руководитель. */
export const canRedirect = (u, t) => !!u && !!t && (canReview(u, t) || u.tg_id === t.author_id || (u.tg_id === t.assignee_id && ['admin', 'director', 'manager'].includes(u.role)));

const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
export const REVIEW_SCHEMA = `CREATE TABLE IF NOT EXISTS ai_reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id INTEGER NOT NULL, result TEXT, ai_text TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, decided_at TEXT)`;

/** Кому эскалировать неприятую работу: Виктор и Сардор (решение Анатолия 07.12). Задачи владельца не эскалируются. */
const ESC_NAMES = /^(виктор|сардор)/i;
export async function escalators(env) {
  const d = await readDir(env).catch(() => null);
  if (d) return d.people.filter(x => x.tg && ESC_NAMES.test(x.name || '')).map(x => +x.tg);
  const r = (await env.DB.prepare("SELECT tg_id, full_name FROM users WHERE role IN ('admin','director')").all()).results || [];
  return r.filter(x => ESC_NAMES.test(x.full_name)).map(x => x.tg_id);
}
export async function isOwner(env, tgId) {
  const d = await readDir(env).catch(() => null);
  const p = d && d.people.find(x => x.tg && String(x.tg) === String(tgId));
  return p ? !!p.owner : String(env.ADMIN_TELEGRAM_ID || '').split(',').map(x => x.trim()).includes(String(tgId));
}

export async function aiReview(env, t, result) {
  if (env.REVIEW_AI_FAKE) return env.REVIEW_AI_FAKE(t, result);
  if (!env.AI) return null;
  const sys = `Ты опытный руководитель в EnerGo (сеть зарядных станций для электромобилей в Узбекистане). Сотрудник сдаёт выполненную задачу.
Проверь результат по сути задачи: всё ли сделано, что упущено, какие риски. Потом дай «Альтернативный взгляд»: 1–3 конкретные идеи, как сделать лучше или иначе.
Пиши по-русски, коротко, доброжелательно, без воды. Не выдумывай факты, которых нет в тексте.
Ответ только JSON: {"comments":"2–4 коротких пункта через \\n, что проверить или добавить (или «Замечаний нет»)","alternative":"1–3 идеи через \\n"}`;
  try {
    const r = await Promise.race([
      env.AI.run(env.TASK_AI_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast', { temperature: 0.3, max_tokens: 500, messages: [
        { role: 'system', content: sys },
        { role: 'user', content: `Задача: ${t.title}\nЧто считать готовым: ${t.description}\nСрок: ${t.due_at}\n\nРезультат сотрудника:\n${result}` }] }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 20000))]);
    const raw = typeof r?.response === 'string' ? r.response : JSON.stringify(r?.response || '');
    const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
    const c = String(j.comments || '').trim(), a = String(j.alternative || '').trim();
    return c || a ? { comments: c.slice(0, 1200), alternative: a.slice(0, 1200) } : null;
  } catch { return null; }
}
const aiBlock = r => `🧐 <b>Замечания бота</b>\n${esc(r.comments || 'Замечаний нет')}\n\n💡 <b>Альтернативный взгляд</b>\n${esc(r.alternative || '—')}`;

const overdue = t => new Date(t.due_at).getTime() < Date.now();
async function lateReason(env, id) {
  return (await env.DB.prepare("SELECT detail FROM events WHERE ticket_id=? AND event_type='late_reason' ORDER BY id DESC LIMIT 1").bind(id).first())?.detail || null;
}

/**
 * Сдача работы. Возвращает текст для того, кто сдаёт (в личку), и делает всё остальное сам.
 * deps: {send, notifyAfterAction, ticketText, ticketButtons}
 */
export async function submitWork(env, u, t, result, deps) {
  const { send, notifyAfterAction } = deps;
  // Руководитель закрывает за исполнителя — как раньше, без проверки ИИ.
  if (u.tg_id !== t.assignee_id) return plainReview(env, u, t, result, deps);
  if (t.next_assignee) return handoff(env, u, t, result, deps);
  if (!['in_progress', 'blocked', 'new'].includes(t.status)) return { ok: false, text: `Сейчас статус задачи не позволяет сдать её.` };
  if (overdue(t) && !(await lateReason(env, t.id))) {
    await addEvent(env, t.id, u.tg_id, 'note', result);
    return { ok: false, text: `⚠️ ${ticketNo(t.id)} просрочена (срок был ${deps.fmt(t.due_at)}). Сначала напишите причину: «По ${ticketNo(t.id)} причина: …», потом сдайте ещё раз. Результат записал в журнал.` };
  }
  if (!result || result.length < 3 || /^(готово|сделал[аи]?|сделано|done|из группы)$/i.test(result.trim())) {
    return { ok: false, text: `Напишите, что сделано, одним сообщением: «По ${ticketNo(t.id)} сделано: …» (ссылка, цифры, фото с подписью). Я проверю и отправлю на приёмку.` };
  }
  if (t.status === 'new') { await applyAction(env, u, t.id, 'take', 'при сдаче'); t = await getTicket(env, t.id); }
  const revised = await env.DB.prepare("SELECT id, ai_text FROM ai_reviews WHERE ticket_id=? AND status='revising' ORDER BY id DESC LIMIT 1").bind(t.id).first();
  if (revised) {
    // Уже дорабатывал по замечаниям — эта сдача идёт постановщику, с тем, что бот предлагал.
    await env.DB.prepare("UPDATE ai_reviews SET status='revised', decided_at=? WHERE id=?").bind(iso(), revised.id).run();
    return finalReview(env, u, await getTicket(env, t.id), result, deps, { ai: JSON.parse(revised.ai_text || '{}'), declined: false });
  }
  const ai = await aiReview(env, t, result);
  if (!ai) return plainReview(env, u, t, result, deps);
  const r = await env.DB.prepare('INSERT INTO ai_reviews(ticket_id,result,ai_text,status,created_at) VALUES(?,?,?,?,?)').bind(t.id, result.slice(0, 3000), JSON.stringify(ai), 'pending', iso()).run();
  const rid = r.meta.last_row_id;
  await addEvent(env, t.id, u.tg_id, 'ai_review', ai.comments.slice(0, 500));
  await send(env, u.tg_id, `📋 ${ticketNo(t.id)} · ${esc(t.title)}\nПроверил ваш результат.\n\n${aiBlock(ai)}\n\nДоработаете или сдать как есть? Постановщик увидит эти замечания и ваш выбор.`,
    { inline_keyboard: [[{ text: '✏️ Доработаю', callback_data: `rv:${rid}:fix` }, { text: '📤 Сдать как есть', callback_data: `rv:${rid}:asis` }]] }, { ticket_id: t.id, kind: 'ai_review' });
  return { ok: true, text: null, pending: true };
}

async function plainReview(env, u, t, result, deps) {
  const r = await applyAction(env, u, t.id, t.status === 'new' && u.tg_id === t.assignee_id ? 'take' : 'review', result);
  if (r.ok && t.status === 'new' && u.tg_id === t.assignee_id) return plainReview(env, u, r.ticket, result, deps);
  if (!r.ok) return { ok: false, text: r.error };
  await deps.notifyAfterAction(env, r.ticket, u, 'review');
  return { ok: true, ticket: r.ticket, text: `${ticketNo(t.id)}: ${r.text}.` };
}

async function finalReview(env, u, t, result, deps, { ai, declined }) {
  const r = await applyAction(env, u, t.id, 'review', result);
  if (!r.ok) return { ok: false, text: r.error };
  const tk = r.ticket;
  const note = declined ? `\n\n⚠️ ${esc(u.full_name)} отказался(лась) учесть замечания и альтернативный взгляд бота.` : `\n\n✅ ${esc(u.full_name)} доработал(а) по замечаниям бота.`;
  if (tk.author_id !== u.tg_id) await send2(deps, env, tk.author_id, `${await deps.doneCard(env, tk)}\n\n${aiBlock(ai)}${note}`, deps.reviewButtons(tk), tk.id, 'review');
  return { ok: true, ticket: tk, text: `${ticketNo(tk.id)} отправлена на проверку. Принимает: ${esc(tk.author_name)}.` };
}
const send2 = (deps, env, to, text, kb, id, kind) => deps.send(env, to, text, kb, { ticket_id: id, kind });

/** Кнопки rv:<id>:fix|asis. */
export async function onReviewCallback(env, u, id, choice, deps) {
  const rv = await env.DB.prepare('SELECT * FROM ai_reviews WHERE id=?').bind(id).first();
  if (!rv || rv.status !== 'pending') return { ok: false, text: 'Уже решено' };
  const t = await getTicket(env, rv.ticket_id);
  if (!t || t.assignee_id !== u.tg_id) return { ok: false, text: 'Это не ваша задача' };
  const ai = JSON.parse(rv.ai_text || '{}');
  if (choice === 'fix') {
    await env.DB.prepare("UPDATE ai_reviews SET status='revising', decided_at=? WHERE id=?").bind(iso(), id).run();
    await addEvent(env, t.id, u.tg_id, 'ai_fix', '');
    return { ok: true, text: `Хорошо. Когда доработаете, пришлите итог: «По ${ticketNo(t.id)} сделано: …». Отправлю постановщику вместе с замечаниями.` };
  }
  await env.DB.prepare("UPDATE ai_reviews SET status='declined', decided_at=? WHERE id=?").bind(iso(), id).run();
  await addEvent(env, t.id, u.tg_id, 'ai_declined', '');
  return finalReview(env, u, t, rv.result, deps, { ai, declined: true });
}

/** «По EG-0042 причина: …» — причина просрочки. */
export const REASON_RE = /^по\s+eg-?0*(\d+)[\s,.:—-]*(?:причина|потому что|из-за)\s*[:\-—]?\s*(.+)$/is;
export async function saveLateReason(env, u, t, reason, send) {
  await addEvent(env, t.id, u.tg_id, 'late_reason', reason.slice(0, 1000));
  if (t.author_id !== u.tg_id) await send(env, t.author_id, `🕒 Причина просрочки ${ticketNo(t.id)} · ${esc(t.title)}\n${esc(u.full_name)}: ${esc(reason)}`, undefined, { ticket_id: t.id, kind: 'late_reason' });
  return `Записал причину по ${ticketNo(t.id)}. Теперь можно сдать: «По ${ticketNo(t.id)} сделано: …».`;
}

// Станция не работает (решение Анатолия 07.12): сначала Алибек смотрит и пишет комментарий, потом задача
// переходит к Озоду, а он назначает ответственного из своей команды.
const SERVICE_HELPER = /^тимран/i;
async function handoff(env, u, t, comment, deps) {
  const c = String(comment || '').replace(/^по\s+eg-?\d+[\s,.:—-]*(сделано|сделал[аи]?|готово|комментарий)?[\s:—-]*/i, '').trim();
  if (c.length < 3 || /^(готово|из группы)$/i.test(c)) return { ok: false, text: `Напишите комментарий по станции: «По ${ticketNo(t.id)} сделано: что выяснили, что нужно сделать». Потом задача уйдёт дальше.` };
  const next = await env.DB.prepare('SELECT * FROM users WHERE tg_id=?').bind(t.next_assignee).first();
  if (!next) return plainReview(env, u, t, comment, deps);
  const desc = `Диагностика (${u.full_name}): ${c}`.slice(0, 2000);
  const r = await env.DB.prepare("UPDATE tickets SET assignee_id=?, next_assignee=NULL, status='new', description=?, updated_at=? WHERE id=? AND assignee_id=?").bind(next.tg_id, desc, iso(), t.id, u.tg_id).run();
  if (!r.meta.changes) return { ok: false, text: 'Задачу только что изменил кто-то другой' };
  await addEvent(env, t.id, u.tg_id, 'handoff', `${u.full_name} → ${next.full_name}: ${c}`.slice(0, 1000));
  const tk = await getTicket(env, t.id);
  // Тимран помогает с сервисом и хочет развиваться в нём (Анатолий 07.12): первый в списке и получает копию диагностики.
  const team = ((await env.DB.prepare("SELECT tg_id, full_name FROM users WHERE department=? AND tg_id<>? AND role IN ('employee','manager','director') ORDER BY full_name").bind(next.department, next.tg_id).all()).results || [])
    .sort((a, b) => SERVICE_HELPER.test(b.full_name) - SERVICE_HELPER.test(a.full_name)).slice(0, 8);
  for (const h of team.filter(x => SERVICE_HELPER.test(x.full_name))) await deps.send(env, h.tg_id, `👀 Для сведения: ${ticketNo(tk.id)} · ${esc(tk.title)}\n${esc(desc)}\nЗадача у ${esc(next.full_name)}, он(а) назначит исполнителя.`, undefined, { ticket_id: tk.id, kind: 'cc' });
  const kb = { inline_keyboard: [[{ text: '▶️ Возьму сам', callback_data: `t:${tk.id}:take` }], ...team.map(x => [{ text: '👤 Передать: ' + x.full_name, callback_data: `ho:${tk.id}:${x.tg_id}` }])] };
  await deps.send(env, next.tg_id, `🔧 Задача после диагностики. Назначьте ответственного или возьмите сами.\n\n${deps.ticketText(tk)}`, kb, { ticket_id: tk.id, kind: 'assigned' });
  if (tk.author_id !== u.tg_id && tk.author_id !== next.tg_id) await deps.send(env, tk.author_id, `🔧 ${ticketNo(tk.id)}: ${esc(u.full_name)} дал(а) комментарий, задача передана ${esc(next.full_name)}.\n${esc(c)}`, undefined, { ticket_id: tk.id, kind: 'handoff' });
  return { ok: true, ticket: tk, text: `${ticketNo(tk.id)}: комментарий записал, задача передана ${esc(next.full_name)}.` };
}

/** Кнопка ho:<id>:<tg> — руководитель передаёт задачу сотруднику. */
export async function passTo(env, u, id, toId, deps) {
  const t = await getTicket(env, id);
  if (!t || !canRedirect(u, t)) return { ok: false, text: 'Перенаправить может руководитель или постановщик' };
  if (!['new', 'in_progress', 'blocked'].includes(t.status)) return { ok: false, text: 'Задачу уже нельзя перенаправить' };
  const to = await env.DB.prepare("SELECT * FROM users WHERE tg_id=? AND role!='pending'").bind(toId).first();
  if (!to) return { ok: false, text: 'Сотрудник не подключён к боту' };
  if (to.tg_id === t.assignee_id) return { ok: false, text: 'Задача уже у этого сотрудника' };
  // 18.12 Анатолий: перенаправление — таймер «с постановки» идёт дальше, «с принятия» начнётся у нового исполнителя;
  // кто сколько держал задачу — в истории.
  const held = t.accepted_at ? ` (в работе ${dur(Date.now() - new Date(t.accepted_at).getTime())})` : ' (не принимал(а))';
  const r = await env.DB.prepare("UPDATE tickets SET assignee_id=?, status='new', accepted_at=NULL, block_reason=NULL, updated_at=? WHERE id=? AND assignee_id=?").bind(toId, iso(), id, t.assignee_id).run();
  if (!r.meta.changes) return { ok: false, text: 'Задачу только что изменил кто-то другой' };
  await addEvent(env, id, u.tg_id, 'handoff', `${t.assignee_name}${held} → ${to.full_name}`);
  const tk = await getTicket(env, id);
  await deps.notifyAssignee(env, tk, u.tg_id, `↪️ Вам перенаправлена задача от ${esc(u.full_name)} (была у ${esc(t.assignee_name)})`);
  if (t.assignee_id !== u.tg_id) await deps.send(env, t.assignee_id, `↪️ ${ticketNo(id)} · ${esc(t.title)} перенаправлена: ${esc(to.full_name)} (решил ${esc(u.full_name)}). С вас задача снята.`, undefined, { ticket_id: id, kind: 'handoff' });
  if (tk.author_id !== u.tg_id && tk.author_id !== toId) await deps.send(env, tk.author_id, `↪️ ${ticketNo(id)} · ${esc(tk.title)} перенаправлена: ${esc(t.assignee_name)} → ${esc(to.full_name)} (решил ${esc(u.full_name)}).`, undefined, { ticket_id: id, kind: 'handoff' });
  return { ok: true, ticket: tk, text: `↪️ ${ticketNo(id)} перенаправлена: ${esc(to.full_name)}. Таймер «с постановки» идёт дальше, «с принятия» начнётся, когда ${esc(to.full_name)} нажмёт «Принял». Я слежу за сроком.` };
}
