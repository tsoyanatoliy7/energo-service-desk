// Сбор материалов от сотрудника для базы знаний (Анатолий 12.12.2026: «пусть сервисный бот запросит у Алибека все ТЗ,
// данные и базу знаний CRM колл-центра»). Поручение bot_jobs kind 'ask' шлёт человеку запрос в личку и открывает приём:
// пока приём открыт (until), всё, что человек присылает боту в личку (текст, файлы, фото, голос), сохраняется,
// а не превращается в задачу. «всё» / «готово» закрывает приём.
//   D1 collect_asks  — открытые запросы; collect_items — что прислали (текст и сведения о файле).
//   KV сайта SITE_DATA kbin:<topic>:<id> — сам файл (до 20 МБ: больше Telegram боту не отдаёт), чтобы Claude разобрал его в kb/.
// Персональные данные клиентов в базу знаний не переносятся (kb/README.md), это проверяется при разборе.
import { iso } from './db.mjs';
import { readDir } from './teamdir.mjs';

async function tgDefault(env, method, body) {
  if (env.TG_FAKE) return env.TG_FAKE(method, body);
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
}

/** Файл, вложенный в воркер (files/*.pdf, правило Data в wrangler.toml). В тестах — env.FILES_FAKE. */
async function bundledFile(env, name) {
  if (env.FILES_FAKE) return env.FILES_FAKE[name] || null;
  const { FILES } = await import('./files.mjs');
  return FILES[name] || null;
}

/** Документ в личку (multipart sendDocument). */
export async function sendFile(env, chatId, buf, name, caption) {
  if (env.TG_FAKE) return env.TG_FAKE('sendDocument', { chat_id: chatId, name, size: buf.byteLength, caption });
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  fd.append('document', new Blob([buf], { type: name.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream' }), name);
  if (caption) fd.append('caption', caption);
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: 'POST', body: fd });
  return r.json();
}

export const COLLECT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS collect_asks (tg_id INTEGER PRIMARY KEY, topic TEXT NOT NULL, until TEXT NOT NULL, asked_at TEXT NOT NULL, closed_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS collect_items (id INTEGER PRIMARY KEY AUTOINCREMENT, tg_id INTEGER NOT NULL, topic TEXT NOT NULL, msg_id INTEGER, kind TEXT NOT NULL,
    text TEXT, file_id TEXT, file_name TEXT, mime TEXT, size INTEGER, stored TEXT, group_id TEXT, created_at TEXT NOT NULL)`];
const MAX_FILE = 20 * 1024 * 1024;
const DONE_RE = /^(вс[её]|готово|это вс[её]|больше нет|hammasi|tayyor)[.!)\s]*$/i;
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
const topicOf = t => String(t || 'kb').replace(/[^\w-]/g, '').slice(0, 30) || 'kb';

async function schema(env) { for (const s of COLLECT_SCHEMA) await env.DB.prepare(s).run(); }

/** Telegram ID по почте из справочника сайта (team:dir), если в поручении нет tg_id. */
export async function tgByEmail(env, email) {
  const d = await readDir(env), e = String(email || '').trim().toLowerCase();
  const p = d && e ? d.people.find(x => String(x.email || '').toLowerCase() === e) : null;
  return p?.tg ? Number(p.tg) : null;
}

/** Запасной путь: человек уже писал боту (users) или в группах с ботом (group_msgs). Только однозначное совпадение. */
export async function tgByName(env, names) {
  const ns = (names || []).map(n => String(n).toLowerCase()).filter(Boolean);
  if (!ns.length) return null;
  const ids = new Set();
  const us = (await env.DB.prepare('SELECT tg_id, full_name, username, aliases FROM users').all().catch(() => ({}))).results || [];
  for (const u of us) { const h = [u.full_name, u.username, u.aliases].join(' ').toLowerCase(); if (ns.some(n => h.includes(n))) ids.add(Number(u.tg_id)); }
  if (!ids.size) {
    const gm = (await env.DB.prepare('SELECT DISTINCT from_id, from_name FROM group_msgs WHERE from_id IS NOT NULL').all().catch(() => ({}))).results || [];
    for (const g of gm) if (ns.some(n => String(g.from_name || '').toLowerCase().includes(n))) ids.add(Number(g.from_id));
  }
  return ids.size === 1 ? [...ids][0] : null;
}

/** Поручение 'ask': {tg_id | email | names[], topic, text, days}. Текст — обычный, без HTML. */
export async function ask(env, p0, { send, tg: tgCall = tgDefault }) {
  let p = p0;
  await schema(env);
  // p.candidates + p.expect: несколько Telegram ID (напр. последние нажавшие /start), берём того, чьё имя в Telegram подходит.
  if (p.candidates?.length && p.expect?.length) {
    const seen = [];
    for (const id of p.candidates) {
      const c = await tgCall(env, 'getChat', { chat_id: id }).catch(() => null);
      const nm = c?.ok ? [c.result.first_name, c.result.last_name, c.result.username].filter(Boolean).join(' ') : '';
      seen.push(`${id}:${nm || '?'}`);
      if (nm && p.expect.some(e => nm.toLowerCase().includes(String(e).toLowerCase()))) { p = { ...p, tg_id: id, check_name: true }; break; }
    }
    if (!p.tg_id) return { ok: false, error: 'никто из кандидатов не подошёл по имени', seen };
  }
  const tgId = Number(p.tg_id) || await tgByEmail(env, p.email) || await tgByName(env, p.names);
  if (!tgId) return { ok: false, error: 'нет Telegram ID: человек не привязал Telegram на сайте и не найден в боте по имени' };
  const text = String(p.text || '').trim();
  if (!text) return { ok: false, error: 'пустой текст' };
  // Кто это (имя из Telegram) — для отчёта Анатолию, что запрос ушёл нужному человеку.
  const who = p.check_name ? await tgCall(env, 'getChat', { chat_id: tgId }).catch(() => null) : null;
  const name = who?.ok ? [who.result.first_name, who.result.last_name].filter(Boolean).join(' ') + (who.result.username ? ' @' + who.result.username : '') : undefined;
  const r = await send(env, tgId, esc(text), null, { kind: 'collect_ask' });
  if (!r?.ok) return { ok: false, tg_id: tgId, name, error: String(r?.description || 'telegram').slice(0, 200) };
  // Файл к запросу (p.doc = {kv, name, caption}): лежит в KV сайта, уходит документом сразу после текста.
  let doc;
  if (p.doc?.kv || p.doc?.file) {
    const buf = p.doc.file ? await bundledFile(env, p.doc.file) : env.SITE_DATA ? await env.SITE_DATA.get(p.doc.kv, 'arrayBuffer') : null;
    if (!buf) doc = { ok: false, error: 'нет файла: ' + (p.doc.file || p.doc.kv) };
    else {
      const d = await sendFile(env, tgId, buf, p.doc.name || 'file.pdf', p.doc.caption || '');
      doc = { ok: !!d?.ok, message_id: d?.result?.message_id || null, error: d?.ok ? undefined : String(d?.description || 'telegram').slice(0, 200) };
    }
  }
  const until = new Date(Date.now() + (Number(p.days) || 14) * 864e5).toISOString();
  await env.DB.prepare('INSERT INTO collect_asks(tg_id,topic,until,asked_at,closed_at) VALUES(?,?,?,?,NULL) ON CONFLICT(tg_id) DO UPDATE SET topic=excluded.topic, until=excluded.until, asked_at=excluded.asked_at, closed_at=NULL')
    .bind(tgId, topicOf(p.topic), until, iso()).run();
  return { ok: true, tg_id: tgId, name, message_id: r?.result?.message_id || null, doc, until };
}

// Рабочие сообщения (про станции и задачи) не забираем в сбор: 13.12 ответы Алибека на сводку Energo-Tech
// («По EnerGo 6…», «По EnerGo 83 — кнопку отжали») ушли в сбор вместо обычной обработки.
const WORK_RE = /\bEG[-\s]?\d|energo\s*-?\s*\d{1,3}\b|эз?с\s*№?\s*\d/i;
const ASK_RE = /баз[аеуы] знаний|материал/i;
// 18.12 Анатолий: «пусть бот собирает со всех информацию не только в личке, но и в группе» — пока приём открыт,
// в группе берём голосовые, файлы и тексты по теме задания (процессы, CRM, скрипты…), рабочие вопросы по станциям — нет.
const TOPIC_RE = /процесс|crm|скрипт|оператор|баз[аеуы] знаний|(?<![а-яё])тз(?![а-яё])|инструкц|регламент|колл-?центр|справочник|ocpi|сценари|шаблон/i;
export function forGroupCollect(m) {
  const t = String(m.text || m.caption || '');
  if (WORK_RE.test(t)) return false;
  if (fileOf(m)) return true;
  return t.trim().length >= 3 && TOPIC_RE.test(t);
}
/** Брать ли сообщение в сбор: файл, ответ на запрос бота или обычный текст без признаков рабочего вопроса. */
export function forCollect(m) {
  if (fileOf(m)) return !m.reply_to_message || ASK_RE.test(m.reply_to_message.text || '');
  if (m.reply_to_message) return ASK_RE.test(m.reply_to_message.text || '');
  return !WORK_RE.test(String(m.text || m.caption || ''));
}

export async function activeAsk(env, tgId) {
  const a = await env.DB.prepare('SELECT * FROM collect_asks WHERE tg_id=? AND closed_at IS NULL').bind(tgId).first().catch(() => null);
  return a && new Date(a.until).getTime() > Date.now() ? a : null;
}

function fileOf(m) {
  if (m.document) return { kind: 'document', ...m.document };
  if (m.photo?.length) return { kind: 'photo', ...m.photo[m.photo.length - 1], file_name: `photo-${m.message_id}.jpg`, mime_type: 'image/jpeg' };
  for (const k of ['video', 'voice', 'audio', 'video_note']) if (m[k]) return { kind: k, ...m[k] };
  return null;
}

async function storeFile(env, f, key, tgCall) {
  if (!env.SITE_DATA || (f.file_size || 0) > MAX_FILE) return null;
  const g = await tgCall(env, 'getFile', { file_id: f.file_id }).catch(() => null);
  if (!g?.ok || !g.result?.file_path) return null;
  const res = env.TG_FILE_FAKE ? await env.TG_FILE_FAKE(g.result.file_path) : await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${g.result.file_path}`);
  if (!res?.ok) return null;
  const buf = await res.arrayBuffer();
  await env.SITE_DATA.put(key, buf, { metadata: { name: String(f.file_name || '').slice(0, 120), mime: f.mime_type || '' } });
  f._buf = buf;
  return key;
}

/** Голосовое → текст (18.12 Анатолий: «процессы можно наговорить голосовыми, бот примет»). Workers AI Whisper. */
export async function transcribe(env, buf) {
  if (!env.AI || !buf) return '';
  if (env.STT_FAKE) return env.STT_FAKE(buf);
  const b64 = () => { const u = new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
  try {
    const r = await env.AI.run('@cf/openai/whisper-large-v3-turbo', { audio: b64() });
    if (/[a-zа-яёўқғҳ]{2}/i.test(r?.text || '')) return r.text.trim();
  } catch (e) { console.error('stt turbo', e?.message || e); }
  try {
    const r = await env.AI.run('@cf/openai/whisper', { audio: [...new Uint8Array(buf)] });
    return /[a-zа-яёўқғҳ]{2}/i.test(r?.text || '') ? String(r.text).trim() : '';
  } catch (e) { console.error('stt', e?.message || e); return ''; }
}

/** Задача Service Desk, привязанная к приёму (jobs.mjs kind 'ticket' collect:true): ответ → «В работе», «всё» → «На проверке». */
async function linkedTicket(env, tgId, to) {
  const k = await env.DB.prepare('SELECT value FROM settings WHERE key=?').bind('collect_ticket:' + tgId).first().catch(() => null);
  if (!k?.value) return;
  const from = to === 'review' ? ['new', 'in_progress'] : ['new'];
  const now = iso();
  await env.DB.prepare(`UPDATE tickets SET status=?, updated_at=?, accepted_at=COALESCE(accepted_at, ?), done_at=? WHERE id=? AND status IN (${from.map(() => '?').join(',')})`)
    .bind(to, now, now, to === 'review' ? now : null, Number(k.value), ...from).run().catch(() => {});
}

/** Сообщение в личку, пока приём открыт. true — обработано здесь. */
export async function onCollect(env, m, a, { send, tg, group = null }) {
  const text = (group ? `[группа «${group}»] ` : '') + String(m.text || m.caption || '').trim();
  const to = group ? a.tg_id : m.chat.id;
  if (!group && !fileOf(m) && DONE_RE.test(text)) {
    await env.DB.prepare('UPDATE collect_asks SET closed_at=? WHERE tg_id=?').bind(iso(), a.tg_id).run();
    await linkedTicket(env, a.tg_id, 'review');
    const n = await env.DB.prepare('SELECT COUNT(*) n FROM collect_items WHERE tg_id=? AND topic=?').bind(a.tg_id, a.topic).first();
    await send(env, m.chat.id, `🙏 Спасибо! Получил ${n?.n || 0} сообщ. и файлов. Разберём и добавим в базу знаний. Если вспомните что-то ещё, напишите Анатолию.`);
    return true;
  }
  const f = fileOf(m);
  const ins = await env.DB.prepare('INSERT INTO collect_items(tg_id,topic,msg_id,kind,text,file_id,file_name,mime,size,group_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .bind(a.tg_id, a.topic, m.message_id || null, f ? f.kind : 'text', text || null, f?.file_id || null, f?.file_name || null, f?.mime_type || null, f?.file_size || null, m.media_group_id || null, iso()).run();
  const id = ins.meta.last_row_id;
  await linkedTicket(env, a.tg_id, 'in_progress');
  let note = '', heard = '';
  // Текст тоже в KV сайта: Claude читает материалы без доступа к D1.
  if (!f && text && env.SITE_DATA) {
    await env.SITE_DATA.put(`kbin:${a.topic}:${id}`, text, { metadata: { name: `text-${id}.txt`, mime: 'text/plain' } }).catch(() => {});
    await env.DB.prepare('UPDATE collect_items SET stored=? WHERE id=?').bind(`kbin:${a.topic}:${id}`, id).run();
  }
  if (f) {
    const key = await storeFile(env, f, `kbin:${a.topic}:${id}`, tg).catch(() => null);
    if (key) await env.DB.prepare('UPDATE collect_items SET stored=? WHERE id=?').bind(key, id).run();
    else note = (f.file_size || 0) > MAX_FILE ? '\n⚠️ Файл больше 20 МБ, бот его скачать не может. Положите его, пожалуйста, на Google Диск и пришлите ссылку.' : '';
    // Голос и видеокружок — сразу в текст: текст в collect_items.text и в KV сайта рядом с файлом.
    if (key && ['voice', 'audio', 'video_note'].includes(f.kind)) {
      const said = await transcribe(env, f._buf);
      if (said) {
        await env.DB.prepare('UPDATE collect_items SET text=? WHERE id=?').bind(((text ? text + '\n' : '') + '🎤 ' + said).slice(0, 20000), id).run();
        if (env.SITE_DATA) await env.SITE_DATA.put(`kbin:${a.topic}:${id}:text`, said, { metadata: { name: `voice-${id}.txt`, mime: 'text/plain' } }).catch(() => {});
        heard = said;
      } else note = '\n🎤 Голосовое сохранил, но распознать сейчас не получилось. Мы расшифруем его сами.';
    }
  }
  // Альбом приходит пачкой сообщений — отвечаем один раз.
  if (m.media_group_id) {
    const prev = await env.DB.prepare('SELECT COUNT(*) n FROM collect_items WHERE group_id=? AND id<?').bind(m.media_group_id, id).first();
    if (prev?.n && !note) return true;
  }
  const said = heard ? `\n🎤 Распознал: «${esc(heard.length > 400 ? heard.slice(0, 400) + '…' : heard)}»` : '';
  await send(env, to, `📥 Сохранил${group ? ` из группы «${esc(group)}»` : ''}${f?.file_name ? ` «${esc(f.file_name)}»` : heard ? ' голосовое' : ''}.${said}\nМожно присылать ещё, в том числе голосовыми${group ? ' и сюда, в личку' : ''}. Когда всё, напишите «всё».${note}`, undefined, group ? { extra: { disable_notification: true } } : undefined);
  return true;
}
