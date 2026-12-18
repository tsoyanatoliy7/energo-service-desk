import { onMyChatMember, onGroupMessage, groupNotice, parsePost, pickGroup, findTopic, rememberTopic } from './groups.mjs';
import { onTechMessage, onOfflineMessage, ruleFor } from './tech.mjs';
import { onCcMessage, stationReport } from './learn.mjs';
import { isPayment, handlePayment } from './payments.mjs';
import { onGroupCallback } from './autotask.mjs';
import { dirPerson, deskRole, isDeskAdmin, isStaff } from './teamdir.mjs';
import { onClientMessage } from './client.mjs';
import { onIntakeMessage } from './intake.mjs';
import { kbText } from './kb.mjs';
import { timersText, avgTimers, dur, timers } from './timers.mjs';
import { hideRe, mentions, hiddenForChat, scrubMessage } from './hidden.mjs';
import { rosterMatch } from './team.mjs';
import { confirmLogin } from './tglogin.mjs';
import { activeAsk, onCollect, forCollect, forGroupCollect } from './collect.mjs';
import { canSet, SETTER_DENY, DUE_CHOICES, dueChoice, routeFor, canAssign, viaHead } from './rules.mjs';
import { submitWork, onReviewCallback, REASON_RE, saveLateReason, passTo, canRedirect } from './review.mjs';
// Логика Telegram-бота: доступ, черновики с одноразовым токеном, действия по задачам, вопросы.
import { iso, ticketNo, STATUS_RU, getUser, activeUsers, getTicket, createTicket, applyAction, canRead, canReview, addEvent } from './db.mjs';
import { detectLang, findPeople, findStation, parseDue, parsePriority, makeTitle, intentOf, TZ_OFFSET_H } from './nlu.mjs';

const SESSION_TTL_MS = 30 * 60e3;

export function fmt(isoStr) {
  const d = new Date(new Date(isoStr).getTime() + TZ_OFFSET_H * 3600e3);
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const kb = rows => ({ inline_keyboard: rows.map(r => r.map(([text, data]) => ({ text, callback_data: data }))) });

export async function tg(env, method, body) {
  if (env.TG_FAKE) return env.TG_FAKE(method, body); // для тестов
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
}
// Люди, которых видит этот человек (без скрытых для него).
async function visibleUsers(env, viewerId) {
  const all = await activeUsers(env), re = hideRe(await hiddenForChat(env, viewerId, tg).catch(() => []));
  return re ? all.filter(x => !mentions(x, re)) : all;
}
export async function send(env, chatId, text, markup, meta) {
  let res;
  // Скрытые люди (решение Анатолия 07.12): кто скрывает, тот не получает упоминаний (личка и группы, где он есть).
  const hide = hideRe(await hiddenForChat(env, chatId, tg).catch(() => []));
  if (hide) {
    if (meta?.ticket_id && mentions(await getTicket(env, meta.ticket_id), hide)) return { ok: true, hidden: true };
    text = scrubMessage(text, hide);
    if (text == null) return { ok: true, hidden: true };
    if (markup?.inline_keyboard) markup = { inline_keyboard: markup.inline_keyboard.map(r => r.filter(b => !mentions(b.text, hide))).filter(r => r.length) };
  }
  try { res = await tg(env, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...(markup ? { reply_markup: markup } : {}), ...(meta?.extra || {}) }); }
  catch (e) { res = { ok: false, description: String(e) }; }
  if (meta?.kind) {
    await env.DB.prepare('INSERT INTO notifications(ticket_id,tg_id,kind,status,error,created_at) VALUES(?,?,?,?,?,?)')
      .bind(meta.ticket_id ?? null, chatId, meta.kind, res?.ok ? 'sent' : 'failed', res?.ok ? null : String(res?.description || 'error').slice(0, 200), iso()).run();
  }
  return res;
}

export function ticketText(t) {
  const od = t.status !== 'closed' && t.status !== 'review' && new Date(t.due_at).getTime() < Date.now();
  return `🎫 <b>${ticketNo(t.id)}</b> · ${esc(t.title)}\nСтатус: ${STATUS_RU[t.status]}${od ? ' · ⚠️ просрочено' : ''}\nПриоритет: ${t.priority}\nИсполнитель: ${esc(t.assignee_name)} (${esc(t.assignee_department)})\nСрок: ${fmt(t.due_at)}${timersText(t)}${t.station ? `\nСтанция: ${esc(t.station)}` : ''}${t.block_reason && t.status === 'blocked' ? `\nБлокер: ${esc(t.block_reason)}` : ''}\nПостановщик: ${esc(t.author_name)}\n\nЧто нужно сделать: ${esc(t.description)}`;
}
const EV_RU = { ai_review: 'Бот проверил результат', handoff: '↪️ Перенаправлена', ai_fix: 'Дорабатывает по замечаниям бота', ai_declined: 'Сдал(а) без учёта замечаний бота', late_reason: 'Причина просрочки', created: 'Поставлена', take: 'Принял(а) в работу', block: 'Блокер', unblock: 'Снят блокер', review: 'Сдал(а) на проверку', accept: 'Принята, закрыта', close: 'Закрыта как выполненная', return: 'Возвращена в работу' };
// История задачи: кто и когда поставил, взял, сдал, закрыл.
export async function historyText(env, id) {
  const ev = (await env.DB.prepare('SELECT event_type, detail, created_at FROM events WHERE ticket_id=? ORDER BY id').bind(id).all()).results || [];
  const rows = ev.filter(e => EV_RU[e.event_type]).map(e => `${fmt(e.created_at)} · ${EV_RU[e.event_type]}${e.event_type === 'handoff' && e.detail ? ': ' + esc(String(e.detail).split(':')[0].slice(0, 120)) : ''}`);
  return rows.length ? '\n\n🕒 История:\n' + rows.join('\n') : '';
}
export async function partsText(env, t) {
  if (!t.parent_id) return '';
  const RU = { new: 'не взята', in_progress: 'в работе', blocked: 'блокер', review: 'сдана', closed: 'принята' };
  const p = (await env.DB.prepare('SELECT t.id, t.status, a.full_name FROM tickets t JOIN users a ON a.tg_id=t.assignee_id WHERE t.parent_id=? ORDER BY t.id').bind(t.parent_id).all()).results || [];
  return p.length > 1 ? `\n\n👥 Общая задача ${ticketNo(t.parent_id)}:\n` + p.map(x => `${ticketNo(x.id)} · ${esc(x.full_name)}: ${RU[x.status] || x.status}`).join('\n') : '';
}
export async function cardText(env, t) { return ticketText(t) + await partsText(env, t) + await historyText(env, t.id); }
async function redirectMenuText(env, t) {
  return `↪️ Кому перенаправить ${ticketNo(t.id)} · ${esc(t.title)}?\nСейчас: ${esc(t.assignee_name)}\n\nНет нужного человека в списке? Значит, он ещё не подключён: попросите его нажать Start в @${esc(env.BOT_USERNAME || 'EnerGosdbot')}.`;
}
async function redirectMenu(env, u, t) {
  const ppl = (await visibleUsers(env, u.tg_id)).filter(p => p.tg_id !== t.assignee_id)
    .sort((a, b) => (b.department === t.assignee_department) - (a.department === t.assignee_department) || a.full_name.localeCompare(b.full_name, 'ru')).slice(0, 16);
  const rows = []; for (let i = 0; i < ppl.length; i += 2) rows.push(ppl.slice(i, i + 2).map(p => [`👤 ${p.full_name}`, `ho:${t.id}:${p.tg_id}`]));
  return kb(rows);
}
export const reviewButtons = t => kb([[['✔️ Принять и закрыть', `t:${t.id}:accept`], ['↩️ Вернуть на доработку', `t:${t.id}:return`]]]);
// Что исполнитель сдал: текст последней сдачи, иначе последнее сообщение исполнителя по задаче.
export async function lastResult(env, t) {
  const ev = (await env.DB.prepare("SELECT event_type, actor_id, detail FROM events WHERE ticket_id=? AND event_type IN ('review','note') ORDER BY id DESC LIMIT 20").bind(t.id).all()).results || [];
  const clean = s => String(s || '').replace(/^(задача\s+)?(по\s+)?eg-?\d+[\s,.:—-]*/i, '').replace(/^(сделано|сделал[аи]?|готово|результат)[\s:—-]+/i, '').trim();
  const ok = s => clean(s).length >= 3 && !/^(из группы|при сдаче)$/i.test(clean(s));
  const r = ev.find(e => e.event_type === 'review' && ok(e.detail)) || ev.find(e => e.event_type === 'note' && e.actor_id === t.assignee_id && ok(e.detail));
  return r ? clean(r.detail) : '';
}
/** Понятное уведомление постановщику о сдаче (18.12 Анатолий): что нужно было, что сделано, срок, два таймера, кнопки. */
export async function doneCard(env, t, head = 'на проверке') {
  const res = await lastResult(env, t);
  const doneMs = new Date(t.done_at || t.updated_at || Date.now()).getTime(), dueMs = new Date(t.due_at).getTime();
  const late = doneMs - dueMs;
  const x = timers(t);
  return `📨 <b>${ticketNo(t.id)} ${head}</b> · ${esc(t.title)}\n👤 Исполнитель: ${esc(t.assignee_name)}`
    + `\n🎯 Что нужно было: ${esc(t.description)}`
    + `\n📝 Что сделано: ${res ? esc(res.slice(0, 1500)) : 'исполнитель не написал, только нажал «Сдать». Уточните у него или верните на доработку.'}`
    + `\n📅 Срок: ${fmt(t.due_at)} · сдана ${fmt(new Date(doneMs).toISOString())} ${late > 60e3 ? `(⚠️ опоздание ${dur(late)})` : '(в срок ✅)'}`
    + (x ? `\n⏱ С постановки: ${dur(x.total)}\n⏱ С принятия: ${x.work == null ? '—' : dur(x.work)}` : '')
    + `\n\nПроверьте результат и нажмите кнопку 👇`;
}
function ticketButtons(u, t) {
  const b = [];
  const mine = u.tg_id === t.assignee_id, boss = u.role === 'admin' || u.role === 'director' || (u.role === 'manager' && (u.department === t.assignee_department || u.tg_id === t.author_id));
  if (t.status === 'new' && (mine || boss)) b.push(['▶️ Принял в работу', `t:${t.id}:take`]);
  if (['in_progress', 'blocked'].includes(t.status) && (mine || boss)) b.push(['✅ На проверку', `t:${t.id}:review`]);
  if (t.status === 'blocked' && (mine || boss)) b.push(['↩️ Снять блокер', `t:${t.id}:unblock`]);
  if (t.status === 'review' && boss) { b.push(['✔️ Принять и закрыть', `t:${t.id}:accept`]); b.push(['↩️ Вернуть', `t:${t.id}:return`]); }
  const rows = [b];
  if (['new', 'in_progress', 'blocked'].includes(t.status) && boss && !mine) rows.push([['✔️ Выполнена, закрыть', `t:${t.id}:close`]]);
  if (['new', 'in_progress', 'blocked'].includes(t.status) && canRedirect(u, t)) rows.push([['↪️ Перенаправить', `rd:${t.id}`]]);
  if (rows.length > 1) return kb(rows.filter(r => r.length));
  return b.length ? kb([b]) : undefined;
}

async function getSession(env, tgId) {
  const s = await env.DB.prepare('SELECT * FROM sessions WHERE tg_id=?').bind(tgId).first();
  if (!s) return null;
  if (Date.now() - new Date(s.updated_at).getTime() > SESSION_TTL_MS) { await clearSession(env, tgId); return null; }
  return { ...s, payload: JSON.parse(s.payload) };
}
async function setSession(env, tgId, kind, payload, token = null) {
  await env.DB.prepare('INSERT INTO sessions(tg_id,kind,payload,token,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(tg_id) DO UPDATE SET kind=excluded.kind,payload=excluded.payload,token=excluded.token,updated_at=excluded.updated_at')
    .bind(tgId, kind, JSON.stringify(payload), token, iso()).run();
}
const clearSession = (env, tgId) => env.DB.prepare('DELETE FROM sessions WHERE tg_id=?').bind(tgId).run();
const newToken = () => [...crypto.getRandomValues(new Uint8Array(6))].map(b => b.toString(16).padStart(2, '0')).join('');

async function translateTitle(env, text) {
  if (!env.AI) return null;
  try {
    const r = await Promise.race([
      env.AI.run(env.AI_MODEL || '@cf/meta/llama-3.1-8b-instruct-fp8', { temperature: 0, max_tokens: 80, messages: [
        { role: 'system', content: 'Переведи рабочее сообщение с узбекского на русский как короткое название задачи (до 10 слов). Без имён людей, без сроков. Только перевод, без пояснений.' },
        { role: 'user', content: text }] }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 12000))]);
    const out = String(r?.response || '').trim().replace(/^["«]|["»]$/g, '');
    return out && out.length < 160 ? out : null;
  } catch { return null; }
}

function draftText(d, users) {
  const a = users.find(u => u.tg_id === d.assignee_id);
  const ex = (d.extra_ids || []).map(id => users.find(u => u.tg_id === id)).filter(Boolean);
  const who = a ? [a, ...ex].map(x => esc(x.full_name) + ' (' + esc(x.department) + ')').join(', ') : '❓ не выбран';
  return `📝 <b>Черновик задачи</b>\n${esc(d.title || '— без названия —')}\n\n${ex.length ? 'Исполнители' : 'Исполнитель'}: ${who}${ex.length ? '\n(у каждого своя часть: взял/сдал по каждому отдельно)' : ''}\nСрок: ${d.due_explicit ? fmt(d.due_at) : '❓ не указан'}\nПриоритет: ${d.priority}${d.station ? '\nСтанция: ' + esc(d.station) : ''}\nРезультат: ${esc(d.description)}${d.next_assignee ? `\nПосле диагностики: ${esc(users.find(x => x.tg_id === d.next_assignee)?.full_name || '')} назначит исполнителя` : ''}${d.lang !== 'ru' ? `\n\nОригинал: «${esc(d.source_text)}»` : ''}`;
}
async function showDraft(env, chatId, d, users, note) {
  const token = newToken();
  // Иерархия (Анатолий 07.12): вышестоящему задачу не ставим — можно отправить запрос без срока и напоминаний.
  let a = d.assignee_id && users.find(x => x.tg_id === d.assignee_id);
  const me = await getUser(env, d.author_id);
  const head = a && await viaHead(env, me, a, users);
  if (head) {
    d = { ...d, assignee_id: head.tg_id, description: `${d.description}\nПредложено передать: ${a.full_name}` };
    note = (note ? note + '\n' : '') + `${esc(a.full_name)} из отдела «${esc(a.department)}», задача пойдёт через руководителя: ${esc(head.full_name)}. Он возьмёт её сам или передаст.`;
    a = head;
  }
  if (a && !(await canAssign(env, me, a))) {
    await setSession(env, chatId, 'request', { ...d }, token);
    return send(env, chatId, `${esc(a.full_name)} выше по иерархии, поставить задачу нельзя.\nМогу отправить как запрос: без срока, напоминаний и эскалаций.\n\n«${esc(d.source_text || d.title)}»`, kb([[['📩 Отправить запрос', `rq:${token}`], ['✖ Отменить', `x:${token}`]]]));
  }
  // Остальные исполнители: та же иерархия по каждому.
  if (d.extra_ids?.length) {
    const keep = [];
    for (const id of d.extra_ids) {
      let x = users.find(u => u.tg_id === id);
      if (!x) continue;
      const h = await viaHead(env, me, x, users);
      if (h) { note = (note ? note + '\n' : '') + `${esc(x.full_name)}: часть пойдёт через руководителя ${esc(h.full_name)}.`; x = h; }
      if (!(await canAssign(env, me, x))) { note = (note ? note + '\n' : '') + `${esc(x.full_name)} выше по иерархии, убрал из исполнителей.`; continue; }
      if (x.tg_id !== d.assignee_id && !keep.includes(x.tg_id)) keep.push(x.tg_id);
    }
    d = { ...d, extra_ids: keep };
  }
  await setSession(env, chatId, 'draft', d, token);
  // Срок обязателен (опрос Виктора): без него бот спрашивает, кнопки быстрых сроков.
  const dueRows = [DUE_CHOICES.slice(0, 2).map(([c, l]) => [l, `du:${token}:${c}`]), DUE_CHOICES.slice(2).map(([c, l]) => [l, `du:${token}:${c}`])];
  const rows = !d.assignee_id
    ? [...users.filter(u => u.role !== 'pending').slice(0, 8).map(u => [[`👤 ${u.full_name} · ${u.department}`, `a:${token}:${u.tg_id}`]]), [['✖ Отменить', `x:${token}`]]]
    : !d.due_explicit ? [...dueRows, [['✖ Отменить', `x:${token}`]]]
    : [[['✅ Подтвердить', `c:${token}`], ['✖ Отменить', `x:${token}`]]];
  const ask = !d.assignee_id ? 'Кому поставить?' : !d.due_explicit ? 'Какой срок? Выберите кнопкой или напишите: «Срок 12.12 15:00».' : 'Поправить: «Исполнитель …», «Срок завтра 12:00», «Приоритет P1».';
  await send(env, chatId, (note ? note + '\n\n' : '') + draftText(d, users) + (d.route ? `\n\nИсполнитель по правилу: ${esc(d.route)}` : '') + '\n\n' + ask, kb(rows));
}

export async function notifyAssignee(env, t, actorId, prefix = '🆕 Вам задача', warn = true) {
  if (t.assignee_id === actorId) return { ok: true, self: true };
  // Руководителю — ещё кнопки «Передать: …» своей команде (принять или делегировать).
  const a = await getUser(env, t.assignee_id);
  let rows = [[['▶️ Принял в работу', `t:${t.id}:take`]]];
  if (a && ['manager', 'director'].includes(a.role)) {
    const hint = String(t.description || '').match(/Предложено передать: (.+)$/m)?.[1];
    const team = ((await env.DB.prepare("SELECT tg_id, full_name FROM users WHERE department=? AND tg_id<>? AND role IN ('employee','manager') ORDER BY full_name").bind(a.department, a.tg_id).all()).results || [])
      .sort((x, y) => (y.full_name === hint) - (x.full_name === hint)).slice(0, 6);
    rows = [[['▶️ Возьму сам', `t:${t.id}:take`]], ...team.map(x => [[`👤 Передать: ${x.full_name}`, `ho:${t.id}:${x.tg_id}`]]), [['↪️ Перенаправить другому', `rd:${t.id}`]]];
  }
  const r = await send(env, t.assignee_id, prefix + '\n\n' + ticketText(t), kb(rows), { ticket_id: t.id, kind: 'assigned' });
  if (!r?.ok && warn) await send(env, t.author_id, `⚠️ ${ticketNo(t.id)} не доставлена: ${esc(t.assignee_name)} ещё не открыл(а) бота @${esc(env.BOT_USERNAME || '')}. Попросите нажать Start: задача придёт автоматически.`, undefined, { ticket_id: t.id, kind: 'undelivered' });
  return r;
}
export async function notifyAfterAction(env, t, actor, action) {
  if (action === 'accept' || action === 'close') {
    if (t.parent_id) {
      const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM tickets WHERE parent_id=? AND status<>'closed'").bind(t.parent_id).first();
      if (!left?.n) { await send(env, t.author_id, `✅ Общая задача ${ticketNo(t.parent_id)} · ${esc(t.title)}: все части приняты, закрыта.`, undefined, { ticket_id: t.parent_id, kind: 'parent_closed' }); await groupNotice(env, await getTicket(env, t.parent_id), 'closed', send); }
    } else await groupNotice(env, t, 'closed', send);
  }
  if (['take', 'unblock'].includes(action) && t.author_id !== actor.tg_id) await send(env, t.author_id, `▶️ ${esc(actor.full_name)} ${action === 'take' ? 'взял(а) в работу' : 'снял(а) блокер'}: ${ticketNo(t.id)} · ${esc(t.title)}\nСрок: ${fmt(t.due_at)}`, undefined, { ticket_id: t.id, kind: action });
  if (action === 'review' && t.author_id !== actor.tg_id) await send(env, t.author_id, await doneCard(env, t), reviewButtons(t), { ticket_id: t.id, kind: 'review' });
  if (action === 'block' && t.author_id !== actor.tg_id) await send(env, t.author_id, `⛔ ${ticketNo(t.id)}: блокер\n${esc(t.block_reason)}`, undefined, { ticket_id: t.id, kind: 'blocked' });
  if (['accept', 'close', 'return'].includes(action) && t.assignee_id !== actor.tg_id) await send(env, t.assignee_id, `${action !== 'return' ? '✔️ Принято' : '↩️ Возвращено в работу'}: ${ticketNo(t.id)} ${esc(t.title)}`, undefined, { ticket_id: t.id, kind: action });
}

const deps = () => ({ send, notifyAfterAction, ticketText, reviewButtons, fmt, notifyAssignee, doneCard });
/** Сдать работу (с проверкой ИИ). */
export const submit = (env, u, t, text) => submitWork(env, u, t, text, deps());

export async function overdueList(env, u) {
  let sql = `SELECT t.*, a.full_name AS assignee_name, a.department AS assignee_department FROM tickets t JOIN users a ON a.tg_id=t.assignee_id WHERE t.status IN ('new','in_progress','blocked') AND t.due_at < ?`, args = [iso()];
  if (u.role === 'manager') { sql += ' AND a.department=?'; args.push(u.department); }
  if (u.role === 'employee') { sql += ' AND t.assignee_id=?'; args.push(u.tg_id); }
  return (await env.DB.prepare(sql + ' ORDER BY t.due_at').bind(...args).all()).results || [];
}

async function handleText(env, u, chatId, text, opts = {}) {
  const users = await visibleUsers(env, chatId);
  const sess = await getSession(env, chatId);
  const draft = sess?.kind === 'draft' ? sess.payload : null;
  const topic = sess?.kind === 'topic' ? sess.payload : null;
  const rm = text.match(REASON_RE);
  if (rm) {
    const t = await getTicket(env, +rm[1]);
    if (!t || !canRead(u, t)) return send(env, chatId, `Задача ${ticketNo(+rm[1])} не найдена или недоступна.`);
    return send(env, chatId, await saveLateReason(env, u, t, rm[2].trim(), send));
  }
  // 18.12 Анатолий: «Напиши в группу Operational: …» в личке — бот показывает текст и публикует после кнопки.
  const pp = parsePost(text);
  if (pp && ['admin', 'director'].includes(u.role)) {
    if (draft) await clearSession(env, chatId); // публикация, а не задача: висящий черновик снимаем
    const gs = (await env.DB.prepare("SELECT chat_id, title, mode FROM tg_groups WHERE active=1 AND COALESCE(mode,'') NOT IN ('tech','cc','intake')").all()).results || [];
    const g = pickGroup(gs, pp.header);
    if (!g) return send(env, chatId, `В какую группу? Например: «Спроси в группе Operational: кто будет пиццу на обед?»\nДоступны: ${gs.map(x => '«' + esc(x.title) + '»').join(', ') || 'нет'}.`);
    const tp = await findTopic(env, g.chat_id, pp.topic);
    if (tp.missing) return send(env, chatId, `В «${esc(g.title)}» не знаю тему «${esc(pp.topic)}»: Telegram не даёт боту список тем, бот запоминает их по сообщениям.${tp.known?.length ? `\nЗнаю: ${tp.known.map(x => '«' + esc(x) + '»').join(', ')}.` : ''}\nНапишите в нужной теме что угодно с @${esc(env.BOT_USERNAME || 'EnerGosdbot')}, и повторите команду. Или опубликую в общий чат группы — напишите без темы.`);
    const tok = newToken();
    await env.DB.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').bind('post:' + tok, JSON.stringify({ chat_id: g.chat_id, title: g.title + (tp.name ? ' → ' + tp.name : ''), thread_id: tp.thread_id || null, text: pp.body, by: u.tg_id })).run();
    return send(env, chatId, `📣 Опубликую в «${esc(g.title)}»${tp.name ? `, тема «${esc(tp.name)}»` : ''}:\n\n${esc(pp.body)}`, kb([[['📤 Отправить', `pp:${tok}`], ['✖️ Отмена', `pq:${tok}`]]]));
  }
  const it = intentOf(text, { draft, topic });

  if (it.kind === 'draft_cancel') { await clearSession(env, chatId); return send(env, chatId, 'Отменил, ничего не записал.'); }
  if (it.kind === 'draft_confirm') return send(env, chatId, 'Нажмите кнопку «✅ Подтвердить» под черновиком: так не будет случайных дублей.');
  if (it.kind === 'draft_edit') {
    const d = { ...draft };
    if (it.field === 'assignee') {
      const hits = findPeople(it.value, users);
      if (!hits.length) return send(env, chatId, `Не нашёл «${esc(it.value)}» среди подтверждённых сотрудников. Черновик не менял. Напишите имя как в Telegram или выберите кнопкой.`);
      const ids = [...new Set(hits.map(h => h.user.tg_id))];
      d.assignee_id = ids[0]; d.extra_ids = ids.slice(1);
    }
    if (it.field === 'due') { const p = parseDue(it.value); d.due_at = p.due; d.due_explicit = true; }
    if (it.field === 'priority') d.priority = it.value;
    if (it.field === 'station') { const st = findStation('EnerGo ' + it.value.replace(/energo/i, ''), await stationIds(env)); if (st) d.station = st; }
    if (it.field === 'title') d.title = it.value;
    if (it.field === 'description') d.description = it.value;
    return showDraft(env, chatId, d, users, 'Ок, поправил этот же черновик.');
  }
  if (it.kind === 'help') return send(env, chatId, helpText(u));
  if (it.kind === 'my_tasks') {
    // 18.12 Анатолий: /tasks у постановщика пустой — показываем и «мне поручено», и «я поставил».
    const q = w => env.DB.prepare(`SELECT t.*, a.full_name AS assignee_name FROM tickets t JOIN users a ON a.tg_id=t.assignee_id WHERE ${w} AND t.status!='closed' ORDER BY t.status='review' DESC, t.due_at`).bind(u.tg_id).all().then(x => x.results || []);
    const mine = await q('t.assignee_id=?'), set = (await q('t.author_id=?')).filter(t => t.assignee_id !== u.tg_id);
    const line = (t, who) => `${t.status === 'review' ? '📨' : t.status !== 'review' && new Date(t.due_at).getTime() < Date.now() ? '⚠️' : '•'} ${ticketNo(t.id)} · ${esc(t.title)}${who ? ` · ${esc(t.assignee_name)}` : ''} · ${STATUS_RU[t.status]} · до ${fmt(t.due_at)} · ⏱ ${dur(timers(t)?.total)}`;
    const parts = [];
    if (mine.length) parts.push(`📋 Мне поручено (${mine.length}):\n` + mine.map(t => line(t)).join('\n'));
    if (set.length) parts.push(`📤 Я поставил(а) (${set.length}):\n` + set.slice(0, 40).map(t => line(t, true)).join('\n') + (set.length > 40 ? `\n… и ещё ${set.length - 40}` : ''));
    const rv = set.filter(t => t.status === 'review').length;
    return send(env, chatId, parts.length ? parts.join('\n\n') + (rv ? `\n\n📨 Ждут вашей проверки: ${rv}. Напишите «Что по EG-…», чтобы открыть, или «Закрой EG-…».` : '') : 'Открытых задач нет 👍');
  }
  if (it.kind === 'overdue') {
    const r = await overdueList(env, u);
    await setSession(env, chatId, 'topic', { type: 'overdue', ids: r.map(t => t.id) });
    return send(env, chatId, r.length ? `⚠️ Просрочено: ${r.length}\n` + r.map(t => `${ticketNo(t.id)} · ${esc(t.title)} · ${esc(t.assignee_name)} · срок был ${fmt(t.due_at)}`).join('\n') : 'Просрочек нет 👍');
  }
  if (it.kind === 'reminders_q') {
    const ids = topic?.ids?.length ? topic.ids : (await overdueList(env, u)).map(t => t.id);
    if (!ids.length) return send(env, chatId, 'Сейчас нет просроченных задач, напоминать было не о чем.');
    await setSession(env, chatId, 'topic', { type: 'overdue', ids });
    const lines = [];
    for (const id of ids) {
      const c = await env.DB.prepare(`SELECT SUM(status='sent') AS ok, SUM(status='failed') AS bad, MAX(created_at) AS last FROM notifications WHERE ticket_id=? AND kind IN ('reminder','overdue')`).bind(id).first();
      lines.push(`${ticketNo(id)}: ${c?.ok || 0} отправлено${c?.bad ? `, ${c.bad} с ошибкой` : ''}${c?.last ? `, последнее ${fmt(c.last)}` : ''}`);
    }
    return send(env, chatId, `🔔 Напоминания по ${ids.length === 1 ? 'этой задаче' : 'этим ' + ids.length + ' задачам'}:\n${lines.join('\n')}\n\n«Отправлено» значит, что Telegram принял сообщение. Прочитал ли человек, Telegram не сообщает.`);
  }
  if (it.kind === 'report') return send(env, chatId, await reportText(env, u, false));
  if (it.kind.startsWith('ticket_')) {
    const t = await getTicket(env, it.id);
    if (!t || !canRead(u, t)) return send(env, chatId, `Задача ${ticketNo(it.id)} не найдена или недоступна.`);
    if (it.kind === 'ticket_show') return send(env, chatId, await cardText(env, t), ticketButtons(u, t));
    if (it.kind === 'ticket_redirect') {
      if (!canRedirect(u, t)) return send(env, chatId, `Перенаправить ${ticketNo(t.id)} может постановщик (${esc(t.author_name)}) или руководитель.`);
      const hits = findPeople(text.replace(/\beg[-\s]?\d+\b/i, ''), users).filter(h => h.user.tg_id !== u.tg_id || h.user.tg_id !== t.assignee_id);
      const who = hits.find(h => h.user.tg_id !== t.assignee_id)?.user;
      if (!who) return send(env, chatId, (/[А-ЯЁA-Z][а-яёa-z]{2,}/.test(text.replace(/^по\s+eg-?\d+/i, '').replace(/перенаправ\S*|переда\S*|переназнач\S*/i, '')) ? 'Не нашёл этого человека среди подключённых к боту: пусть нажмёт Start в @' + esc(env.BOT_USERNAME || 'EnerGosdbot') + '. ' : '') + await redirectMenuText(env, t), await redirectMenu(env, u, t));
      const r = await passTo(env, u, t.id, who.tg_id, deps());
      return send(env, chatId, r.text);
    }
    // Закрыть словами (18.12): постановщик/руководитель — «Закрой», «Принимаю», «Выполнена»; исполнитель — это сдача.
    const boss = canReview(u, t) && u.tg_id !== t.assignee_id;
    if (it.kind === 'ticket_close' || (it.kind === 'ticket_done' && boss)) {
      if (t.status === 'closed') return send(env, chatId, `${ticketNo(t.id)} уже закрыта.\n\n` + await cardText(env, t));
      if (boss) {
        const r = await applyAction(env, u, t.id, t.status === 'review' ? 'accept' : 'close', 'словами: ' + text.slice(0, 200));
        if (!r.ok) return send(env, chatId, r.error);
        await notifyAfterAction(env, r.ticket, u, t.status === 'review' ? 'accept' : 'close');
        return send(env, chatId, `✔️ ${ticketNo(t.id)} закрыта.\n\n` + await cardText(env, r.ticket));
      }
      if (u.tg_id !== t.assignee_id) return send(env, chatId, `Закрыть ${ticketNo(t.id)} может постановщик (${esc(t.author_name)}) или руководитель.`);
    }
    if (it.kind === 'ticket_note') {
      await addEvent(env, t.id, u.tg_id, 'note', text);
      // Комментарий по задаче — второй стороне (постановщик ↔ исполнитель), а не новая задача.
      const other = u.tg_id === t.assignee_id ? t.author_id : u.tg_id === t.author_id ? t.assignee_id : null;
      if (other && other !== u.tg_id) await send(env, other, `💬 ${ticketNo(t.id)} · ${esc(t.title)}\n${esc(u.full_name)}: ${esc(text.replace(/^по\s+eg-?\d+[\s,.:—-]*/i, ''))}`, ticketButtons(await getUser(env, other), t), { ticket_id: t.id, kind: 'note' });
      return send(env, chatId, `Записал в ${ticketNo(t.id)}${other && other !== u.tg_id ? ' и передал ' + esc(other === t.author_id ? t.author_name : t.assignee_name) : ''}.`);
    }
    if (it.kind !== 'ticket_block') {
      const s = await submit(env, u, t, text);
      if (s.pending) return { ok: true };
      return send(env, chatId, s.ok && s.ticket ? `${s.text}\n\n` + await cardText(env, s.ticket) : s.text);
    }
    const r = await applyAction(env, u, t.id, 'block', text);
    if (!r.ok) { await addEvent(env, t.id, u.tg_id, 'note', text); return send(env, chatId, `${r.error}. Сообщение записал в журнал ${ticketNo(t.id)}.`); }
    await notifyAfterAction(env, r.ticket, u, 'block');
    return send(env, chatId, `${ticketNo(t.id)}: ${r.text}.\n\n` + await cardText(env, r.ticket));
  }
  // Счета и оплаты — только бот оплат (решение Анатолия 07.12)
  if (!draft && isPayment(text)) return send(env, chatId, await handlePayment(env, u, text));
  const hits = findPeople(text, users);
  // Нет имени исполнителя, а у человека есть открытые задачи — скорее это ответ по задаче, а не новая (ошибка 07.12: «Проверил» стало задачей).
  if (!hits.length && !opts.newTask) {
    const mine = (await env.DB.prepare(`SELECT id, title FROM tickets WHERE status IN ('new','in_progress','blocked','review') AND (assignee_id=? OR author_id=?) ORDER BY updated_at DESC LIMIT 3`).bind(u.tg_id, u.tg_id).all()).results || [];
    if (mine.length) {
      const token = newToken();
      await setSession(env, chatId, 'which', { text }, token);
      return send(env, chatId, 'Это по какой задаче?', kb([...mine.map(t => [[`📌 ${ticketNo(t.id)} · ${t.title.slice(0, 40)}`, `w:${token}:${t.id}`]]), ...(canSet(u) ? [[['🆕 Это новая задача', `w:${token}:0`]]] : [])]));
    }
  }
  // Создание задачи — только руководители и Виктор (опрос Виктора 07.12).
  if (!canSet(u)) return send(env, chatId, SETTER_DENY);
  const lang = detectLang(text);
  const due = parseDue(text);
  let title = makeTitle(text, hits);
  if (lang !== 'ru') title = (await translateTitle(env, text)) || title;
  if (!title || title.length < 3) return send(env, chatId, helpText(u));
  const ambiguous = hits.length > 1 && hits[0].i === hits[1].i;
  const rt = !hits.length ? routeFor(text, users.filter(x => x.tg_id !== u.tg_id)) : null;
  const d = {
    title, description: 'Уточнит исполнитель: что считать готовым', priority: parsePriority(text), due_at: due.due, due_explicit: due.explicit,
    station: findStation(text, await stationIds(env)), assignee_id: ambiguous ? null : hits.length ? hits[0].user.tg_id : rt?.user?.tg_id || null,
    extra_ids: ambiguous ? [] : [...new Set(hits.slice(1).map(h => h.user.tg_id))].filter(id => id !== hits[0]?.user.tg_id && id !== u.tg_id),
    route: rt ? rt.rule.why + (rt.user ? '' : ' (этого человека ещё нет в боте, выберите сами)') : null,
    next_assignee: !hits.length && rt?.user && rt?.next ? rt.next.tg_id : null,
    author_id: u.tg_id, source_text: text, lang,
  };
  const res = text.match(/(?:результат|нужно|нужен|чтобы)\s*[:\-]?\s*([^.]+)/i);
  if (res && res[1].length > 5) d.description = res[1].trim();
  return showDraft(env, chatId, d, users);
}

let stCache = null;
async function stationIds(env) {
  if (!stCache) stCache = ((await env.DB.prepare('SELECT id FROM stations').all()).results || []).map(r => r.id);
  return stCache;
}

export function helpText(u) {
  return `EnerGo Service Desk ✅\nРоль: ${u.role}, отдел: ${esc(u.department)}\n\nПишите обычным текстом по-русски или по-узбекски. Перед записью я покажу черновик.\n\nПримеры:\n• «Санжар, проверь зарядку на EnerGo 17 до завтра 18:00, срочно»\n• «По EG-0042 заменили кабель, тестовая зарядка прошла»\n• «По EG-0042 ждём запчасть»\n• «Мои задачи» · «Сводка по просрочкам» · «А ты напоминал?»\n• «/kb возврат» или «? заряд не идёт» — база знаний`;
}

export async function reportText(env, u, weekly) {
  const scoped = u.role === 'manager';
  const base = ` FROM tickets t JOIN users a ON a.tg_id=t.assignee_id WHERE 1=1${scoped ? ' AND a.department=?' : ''}`;
  const q = (sql, ...extra) => env.DB.prepare(sql).bind(...(scoped ? [u.department] : []), ...extra);
  const counts = {};
  for (const r of ((await q('SELECT t.status AS s, COUNT(*) AS n' + base + ' GROUP BY t.status').all()).results || [])) counts[r.s] = r.n;
  const overdue = (await q("SELECT COUNT(*) AS n" + base + " AND t.status IN ('new','in_progress','blocked') AND t.due_at<?", iso()).first())?.n || 0;
  const week = (await q("SELECT COUNT(*) AS n" + base + " AND t.status='closed' AND t.closed_at>=?", iso(Date.now() - 7 * 864e5)).first())?.n || 0;
  const bl = (await q("SELECT t.id,t.title" + base + " AND t.status='blocked' ORDER BY t.due_at LIMIT 10").all()).results || [];
  const open = (counts.new || 0) + (counts.in_progress || 0) + (counts.blocked || 0) + (counts.review || 0);
  // Таймеры (16.12): средние по задачам, выполненным за 7 дней, и самая долгая из открытых.
  const doneRows = (await q("SELECT t.*" + base + " AND t.done_at>=?", iso(Date.now() - 7 * 864e5)).all()).results || [];
  const av = avgTimers(doneRows);
  const longest = (await q("SELECT t.*" + base + " AND t.status IN ('new','in_progress','blocked') ORDER BY t.created_at LIMIT 1").first()) || null;
  const tm = (av ? `\n\n⏱ Выполнено за 7 дней: ${av.n}\nВ среднем с постановки: ${dur(av.total)}\nВ среднем с принятия: ${dur(av.work)}` : '')
    + (longest ? `\n⏳ Дольше всех открыта: ${ticketNo(longest.id)} · ${dur(Date.now() - new Date(longest.created_at).getTime())}` : '');
  return `📊 EnerGo · ${weekly ? 'Неделя' : 'Отчёт'}${scoped ? '\nОтдел: ' + esc(u.department) : ''}\n\nОткрытые: ${open}\nВ работе: ${counts.in_progress || 0}\nБлокеры: ${counts.blocked || 0}\nНа проверке: ${counts.review || 0}\nПросрочено: ${overdue}\nЗакрыто за 7 дней: ${week}${tm}${bl.length ? '\n\nБлокеры:\n' + bl.map(x => `${ticketNo(x.id)} ${esc(x.title)}`).join('\n') : ''}`;
}

async function handleCallback(env, u, cq) {
  const chatId = cq.message?.chat?.id ?? u.tg_id, data = cq.data || '';
  const ack = text => tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, ...(text ? { text } : {}) });
  const dropButtons = () => cq.message && tg(env, 'editMessageReplyMarkup', { chat_id: chatId, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
  let m = data.match(/^du:([0-9a-f]{12}):(d\d)$/);
  if (m) {
    const sess = await getSession(env, chatId);
    if (!sess || sess.kind !== 'draft' || sess.token !== m[1]) { await dropButtons(); return ack('Этот черновик уже неактуален'); }
    await dropButtons(); await ack();
    return showDraft(env, chatId, { ...sess.payload, due_at: dueChoice(m[2]), due_explicit: true }, await visibleUsers(env, chatId), 'Ок, срок поставил.');
  }
  m = data.match(/^w:([0-9a-f]{12}):(\d+)$/);
  if (m) {
    const sess = await getSession(env, chatId);
    if (!sess || sess.kind !== 'which' || sess.token !== m[1]) { await dropButtons(); return ack('Уже неактуально'); }
    await clearSession(env, chatId); await dropButtons(); await ack();
    return +m[2] ? handleText(env, u, chatId, `По ${ticketNo(+m[2])} ${sess.payload.text}`) : handleText(env, u, chatId, sess.payload.text, { newTask: true });
  }
  m = data.match(/^rq:([0-9a-f]{12})$/);
  if (m) {
    const sess = await getSession(env, chatId);
    if (!sess || sess.kind !== 'request' || sess.token !== m[1]) { await dropButtons(); return ack('Уже неактуально'); }
    await clearSession(env, chatId); await dropButtons(); await ack('Отправлено');
    const d = sess.payload, a = await getUser(env, d.assignee_id);
    const r = await send(env, d.assignee_id, `📩 Запрос от ${esc(u.full_name)} (не задача, без срока):\n${esc(d.source_text || d.title)}`, undefined, { kind: 'request' });
    return send(env, chatId, r?.ok ? `Отправил запрос: ${esc(a?.full_name || '')}.` : `Не доставил: ${esc(a?.full_name || '')} ещё не открыл(а) бота.`);
  }
  m = data.match(/^p([pq]):([0-9a-f]{12})$/);
  if (m) {
    const row = await env.DB.prepare('SELECT value FROM settings WHERE key=?').bind('post:' + m[2]).first();
    if (!row) return ack('Уже отправлено или отменено');
    await env.DB.prepare('DELETE FROM settings WHERE key=?').bind('post:' + m[2]).run();
    await dropButtons();
    if (m[1] === 'q') { await ack('Отменено'); return send(env, chatId, 'Отменил, в группу ничего не ушло.'); }
    const p = JSON.parse(row.value);
    if (!['admin', 'director'].includes(u.role)) return ack('Нет прав');
    const r = await send(env, p.chat_id, esc(p.text), undefined, { kind: 'announce', extra: p.thread_id ? { message_thread_id: p.thread_id } : {} });
    await ack(r?.ok ? 'Отправлено' : 'Не отправилось');
    return send(env, chatId, r?.ok ? `✅ Опубликовал в «${esc(p.title)}».` : `Не получилось отправить в «${esc(p.title)}»: ${esc(r?.description || 'ошибка Telegram')}.`);
  }
  m = data.match(/^rd:(\d+)$/);
  if (m) {
    const t = await getTicket(env, +m[1]);
    if (!t || !canRedirect(u, t)) return ack('Перенаправить может руководитель или постановщик');
    await ack();
    return send(env, chatId, await redirectMenuText(env, t), await redirectMenu(env, u, t));
  }
  m = data.match(/^ho:(\d+):(\d+)$/);
  if (m) {
    const r = await passTo(env, u, +m[1], +m[2], deps());
    if (!r.ok) return ack(r.text);
    await dropButtons(); await ack('Перенаправлено');
    return send(env, chatId, r.text);
  }
  m = data.match(/^rv:(\d+):(fix|asis)$/);
  if (m) {
    const r = await onReviewCallback(env, u, +m[1], m[2], deps());
    if (!r.ok) return ack(r.text);
    await dropButtons(); await ack('Готово');
    return send(env, chatId, r.text);
  }
  m = data.match(/^([cxa]):([0-9a-f]{12})(?::(\d+))?$/);
  if (m) {
    const sess = await getSession(env, chatId);
    if (!sess || sess.kind !== 'draft' || sess.token !== m[2]) { await dropButtons(); return ack('Этот черновик уже неактуален'); }
    if (m[1] === 'x') { await clearSession(env, chatId); await dropButtons(); await ack(); return send(env, chatId, 'Отменил, ничего не записал.'); }
    if (m[1] === 'a') { await dropButtons(); await ack(); const users = await visibleUsers(env, chatId); return showDraft(env, chatId, { ...sess.payload, assignee_id: +m[3] }, users, 'Ок, исполнитель выбран.'); }
    const d = sess.payload;
    if (!d.assignee_id) return ack('Сначала выберите исполнителя');
    if (!d.due_explicit) return ack('Сначала выберите срок');
    if (!(await canAssign(env, u, await getUser(env, d.assignee_id)))) return ack('Этому человеку задачу поставить нельзя (иерархия)');
    // Одноразовый токен: удаляем сессию до записи, повторное нажатие не создаст дубль.
    const del = await env.DB.prepare('DELETE FROM sessions WHERE tg_id=? AND token=?').bind(chatId, m[2]).run();
    if (!del.meta.changes) return ack('Уже подтверждено');
    const base = { ...d, source_lang: d.lang, source_text: d.lang !== 'ru' || d.source_text ? d.source_text : null };
    const id = await createTicket(env, base);
    // Несколько исполнителей: у каждого своя часть (Анатолий 07.12), части ссылаются на первую.
    const ids = [id];
    for (const x of d.extra_ids || []) { const pid = await createTicket(env, { ...base, assignee_id: x }); await env.DB.prepare('UPDATE tickets SET parent_id=? WHERE id=?').bind(id, pid).run(); ids.push(pid); }
    if (ids.length > 1) await env.DB.prepare('UPDATE tickets SET parent_id=? WHERE id=?').bind(id, id).run();
    await dropButtons(); await ack('Создано');
    const lines = [];
    for (const tid of ids) {
      const tk = await getTicket(env, tid);
      const nr = await notifyAssignee(env, tk, u.tg_id, ids.length > 1 ? `🆕 Вам часть общей задачи (исполнители: ${ids.length})` : '🆕 Вам задача', false);
      lines.push(nr.self ? `${ticketNo(tid)} · вы сами` : nr.ok ? `${ticketNo(tid)} · отправил: ${esc(tk.assignee_name)}` : `${ticketNo(tid)} · ⚠️ Не доставил: ${esc(tk.assignee_name)} ещё не открыл(а) бота @${esc(env.BOT_USERNAME || '')}, придёт после Start`);
    }
    const t = await getTicket(env, id);
    await groupNotice(env, t, 'new', send);
    return send(env, chatId, `✅ Создал${ids.length > 1 ? ' общую задачу' : ''}:\n${lines.join('\n')}\n\n` + await cardText(env, t), ticketButtons(u, t));
  }
  m = data.match(/^t:(\d+):(\w+)$/);
  if (m) {
    if (m[2] === 'block') { await ack(); return send(env, chatId, `Напишите причину: «По ${ticketNo(+m[1])} ждём …»`); }
    if (m[2] === 'review') {
      const t = await getTicket(env, +m[1]);
      if (!t || !canRead(u, t)) return ack('Задача не найдена');
      const s = await submit(env, u, t, '');
      await ack(); if (s.ok) await dropButtons();
      return s.pending ? null : send(env, chatId, s.ok && s.ticket ? `${s.text}\n\n` + await cardText(env, s.ticket) : s.text);
    }
    const r = await applyAction(env, u, +m[1], m[2]);
    if (!r.ok) return ack(r.error);
    await dropButtons(); await ack('Готово');
    await notifyAfterAction(env, r.ticket, u, m[2]);
    return send(env, chatId, `${ticketNo(r.ticket.id)}: ${r.text}.\n\n` + await cardText(env, r.ticket), ticketButtons(u, r.ticket));
  }
  m = data.match(/^ap:(\d+)$/);
  if (m && u.role === 'admin') {
    const nu = await getUser(env, +m[1]);
    const r = rosterMatch(nu?.full_name, nu?.username) || { role: 'employee', department: nu?.department || 'Общее' };
    await env.DB.prepare("UPDATE users SET role=?, department=? WHERE tg_id=? AND role='pending'").bind(r.role, r.department, +m[1]).run();
    await dropButtons(); await ack('Подтверждён');
    await send(env, +m[1], '✅ Доступ открыт. ' + helpText(await getUser(env, +m[1])));
    return send(env, chatId, `Сотрудник подтверждён: ${esc(r.department)}, ${r.role === 'director' ? 'видит все задачи' : r.role === 'manager' ? 'руководитель отдела' : 'сотрудник'}. Поменять можно в админке.`);
  }
  return ack();
}

// Участники офисной группы: Telegram не отдаёт боту список, поэтому запоминаем каждого, кто пишет (или вступает).
async function rememberMember(env, chatId, f) {
  if (!f || f.is_bot) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS group_members (chat_id INTEGER NOT NULL, tg_id INTEGER NOT NULL, name TEXT, username TEXT, last_at TEXT NOT NULL, PRIMARY KEY(chat_id, tg_id))').run();
  await env.DB.prepare('INSERT INTO group_members(chat_id,tg_id,name,username,last_at) VALUES(?,?,?,?,?) ON CONFLICT(chat_id,tg_id) DO UPDATE SET name=excluded.name, username=excluded.username, last_at=excluded.last_at')
    .bind(chatId, f.id, [f.first_name, f.last_name].filter(Boolean).join(' ').slice(0, 80), f.username || null, iso()).run();
}
/** Название офисной группы, где человек состоит (по Telegram getChatMember), или null. */
async function officeMember(env, tgId) {
  const gs = (await env.DB.prepare("SELECT chat_id, title FROM tg_groups WHERE active=1 AND mode='office'").all()).results || [];
  for (const g of gs) {
    const r = await tg(env, 'getChatMember', { chat_id: g.chat_id, user_id: tgId }).catch(() => null);
    if (r?.ok && ['creator', 'administrator', 'member', 'restricted'].includes(r.result?.status)) return g.title;
  }
  return null;
}

export async function handleUpdate(env, upd) {
  const seen = await env.DB.prepare('INSERT OR IGNORE INTO processed_updates(update_id,created_at) VALUES(?,?)').bind(upd.update_id, iso()).run();
  if (!seen.meta.changes) return; // дубль от Telegram
  if (upd.my_chat_member) return onMyChatMember(env, upd.my_chat_member, { send, tg });
  if (upd.message && ['group', 'supergroup'].includes(upd.message.chat?.type)) {
    // Группа статусов станций: пишет другой бот (EnergoBot), поэтому проверяем до отсева ботов.
    const tg0 = await env.DB.prepare("SELECT mode FROM tg_groups WHERE chat_id=? AND active=1 AND mode IN ('tech','cc','intake')").bind(upd.message.chat.id).first().catch(() => null);
    if (tg0?.mode === 'cc') return onCcMessage(env, upd.message, Date.now(), { send });
    if (tg0?.mode === 'intake') { if (upd.message.from?.is_bot) return; return onIntakeMessage(env, upd.message, { notifyAssignee }); }
    if (tg0) { const tx = upd.message.text || upd.message.caption || ''; if (await onOfflineMessage(env, tx)) return; return onTechMessage(env, upd.message, Date.now(), { notifyAssignee }); }
  }
  const from = upd.message?.from || upd.callback_query?.from;
  if (!from || from.is_bot) return;
  // Открытый запрос материалов (collect.mjs): ответы в личке сохраняются для базы знаний, задачи из них не заводятся.
  if (upd.message?.chat?.type === 'private' && !/^\//.test(upd.message.text || '')) {
    const a = await activeAsk(env, from.id);
    if (a && forCollect(upd.message)) return onCollect(env, upd.message, a, { send, tg });
  }
  const chatType = upd.message?.chat?.type || upd.callback_query?.message?.chat?.type;
  // Белый список: бот работает только с сотрудниками из справочника сайта. Клиентам в группах — тишина, в личке — поддержка.
  if (!(await isStaff(env, from.id))) {
    if (upd.callback_query) return tg(env, 'answerCallbackQuery', { callback_query_id: upd.callback_query.id }).catch(() => {});
    if (chatType === 'private') return onClientMessage(env, upd.message, { send });
    return;
  }
  if (upd.message && (chatType === 'group' || chatType === 'supergroup') && upd.message.from && !upd.message.from.is_bot) {
    const a = await activeAsk(env, upd.message.from.id);
    if (a && forGroupCollect(upd.message) && await env.DB.prepare('SELECT 1 FROM tg_groups WHERE chat_id=? AND active=1').bind(upd.message.chat.id).first())
      return onCollect(env, upd.message, a, { send, tg, group: upd.message.chat.title || 'группа' });
  }
  // 18.12 «EnerGo Operational» (весь офис, Анатолий): режим office — бот молчит, запоминает участников; отвечает только на упоминание/reply.
  if (upd.message && (chatType === 'group' || chatType === 'supergroup')) {
    const og = await env.DB.prepare("SELECT 1 FROM tg_groups WHERE chat_id=? AND active=1 AND mode='office'").bind(upd.message.chat.id).first().catch(() => null);
    if (og) { await rememberMember(env, upd.message.chat.id, upd.message.from).catch(() => {}); for (const nm of upd.message.new_chat_members || []) await rememberMember(env, upd.message.chat.id, nm).catch(() => {}); }
  }
  if (upd.message && (chatType === 'group' || chatType === 'supergroup')) return onGroupMessage(env, upd.message, { send, tg, handleText, notifyAssignee, fmt, submit });
  if (upd.callback_query && (chatType === 'group' || chatType === 'supergroup')) return onGroupCallback(env, upd.callback_query, { tg, notifyAssignee, fmt, send, notifyAfterAction, submit });
  if (chatType && chatType !== 'private') return;
  let u = await getUser(env, from.id);
  if (!u) {
    // 18.12: участник офисной группы (mode office) подключается сразу, без подтверждения админом — один шаг (Start).
    const office = await officeMember(env, from.id).catch(() => null);
    // Есть в справочнике сайта — роль и отдел оттуда, без подтверждения; иначе по-старому (ADMIN_TELEGRAM_ID или ждать админа).
    const dr = deskRole(await dirPerson(env, from.id));
    const isAdmin = dr ? dr.role === 'admin' : await isDeskAdmin(env, from.id);
    const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || String(from.id);
    await env.DB.prepare('INSERT OR IGNORE INTO users(tg_id,full_name,username,role,department,created_at) VALUES(?,?,?,?,?,?)')
      .bind(from.id, (dr?.name || name).slice(0, 80), from.username || null, dr ? dr.role : isAdmin ? 'admin' : 'pending', dr ? dr.department : isAdmin ? 'Руководство' : 'Общее', iso()).run();
    u = await getUser(env, from.id);
    if (!dr && !isAdmin && office) {
      await env.DB.prepare("UPDATE users SET role='employee' WHERE tg_id=? AND role='pending'").bind(from.id).run();
      u = await getUser(env, from.id);
      const admins = (await env.DB.prepare("SELECT tg_id FROM users WHERE role='admin'").all()).results || [];
      for (const a of admins) await send(env, a.tg_id, `👤 Подключился(ась) из группы «${esc(office)}»: ${esc(name)}${from.username ? ' @' + esc(from.username) : ''}. Доступ выдан (сотрудник).`, undefined, { kind: 'joined' });
      await send(env, from.id, `Здравствуйте, ${esc(from.first_name || name)}! 👋 Вы подключены к EnerGo Service Desk. Сюда будут приходить ваши задачи, а ответить можно текстом или голосовым.`);
      return;
    }
    if (!dr && !isAdmin) {
      const admins = (await env.DB.prepare("SELECT tg_id FROM users WHERE role='admin'").all()).results || [];
      const guess = rosterMatch(name, from.username);
      for (const a of admins) await send(env, a.tg_id, `👤 Новый человек просит доступ: ${esc(name)}${from.username ? ' @' + esc(from.username) : ''}${guess ? `\nПо оргструктуре: ${esc(guess.department)}` : ''}`, kb([[['✅ Подтвердить', `ap:${from.id}`]]]));
      return send(env, from.id, 'Здравствуйте! Запрос на доступ отправлен руководителю. Как только подтвердят, я напишу.');
    }
  }
  if (u.role === 'pending') return send(env, from.id, 'Доступ ещё не подтверждён. Я напишу, когда руководитель подтвердит.');
  if (upd.callback_query) return handleCallback(env, u, upd.callback_query);
  let text = (upd.message?.text || upd.message?.caption || '').trim();
  // Ответ (reply) на сообщение бота о задаче — это сообщение по этой задаче.
  const rq = String(upd.message?.reply_to_message?.text || '').match(/EG-(\d{4,})/);
  if (rq && text && !/^\//.test(text) && !/eg[-\s]?\d/i.test(text)) text = `По EG-${rq[1]} ${text}`;
  if (!text) return send(env, from.id, 'Пришлите текст. Фото добавляйте с подписью «По EG-0042 …».');
  const lg = text.match(/^\/start login_([0-9a-f]{32})$/);
  if (lg) {
    const r = await confirmLogin(env, lg[1], u);
    if (r === 'ok') return send(env, from.id, '✅ Вход в админку Service Desk подтверждён. Вернитесь на страницу, она откроется сама.\nЕсли это были не вы, напишите Анатолию.');
    if (r === 'not_admin') return send(env, from.id, 'Вход в админку есть только у администраторов.');
    return send(env, from.id, 'Ссылка для входа устарела. Нажмите «Войти через Telegram» на странице ещё раз.');
  }
  // Карточка станции (база проблем): «EnerGo 44», «станция 44», «/st 44» — руководителям.
  const sq = text.match(/^(?:\/st(?:ation)?\s*|станци[яи]\s*№?\s*|energo\s*-?\s*|эз?с\s*)(\d{1,3})\s*\??$/i);
  if (sq && ['admin', 'director', 'manager'].includes(u.role)) return send(env, from.id, await stationReport(env, +sq[1], Date.now(), { ruleFor }));
  // База знаний: «/kb возврат», «? заряд не идёт» — всем сотрудникам.
  const kq = text.match(/^(?:\/kb(?:@\w+)?|\?)\s*(.+)$/i);
  if (kq) return send(env, from.id, kbText(kq[1]));
  if (/^\/(start|help)/.test(text)) return send(env, from.id, helpText(u));
  if (/^\/id/.test(text)) return send(env, from.id, `Ваш Telegram ID: ${from.id}`);
  if (/^\/tasks/.test(text)) return handleText(env, u, from.id, 'мои задачи');
  if (/^\/cancel/.test(text)) { await clearSession(env, from.id); return send(env, from.id, 'Сбросил черновик.'); }
  return handleText(env, u, from.id, text);
}
