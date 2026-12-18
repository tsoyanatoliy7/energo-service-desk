// Разбор обычной речи без ИИ: язык, исполнитель, станция, срок, приоритет, намерение.
// ИИ (Workers AI) используется только для перевода заголовка с узбекского, и то с запасным вариантом.

export const TZ_OFFSET_H = 5; // Ташкент, UTC+5, без перехода на летнее время

export function detectLang(s) {
  if (/[ўқғҳЎҚҒҲ]/.test(s)) return 'uz-cyr';
  if (/[ʻʼ‘’']|\b(bo'yicha|ikkinchi|ishlamayapti|tekshir|qil|kerak|ertaga|bugun|vazifa|bajar|tayyor|yo'q|ha)\b|o'|g'/i.test(s)) return 'uz-lat';
  return 'ru';
}

const norm = s => s.toLowerCase().replace(/ё/g, 'е');
// Основа имени для поиска в падежах: «Димаш» → «димаш» (Димашу, Димаша), «Камила» → «камил» (Камиле, Камилу).
// Имя в Telegram латиницей (Rushana) — ищем и по-русски (Рушана).
const TR = [['sh', 'ш'], ['ch', 'ч'], ['zh', 'ж'], ['ya', 'я'], ['yu', 'ю'], ['yo', 'ё'], ['kh', 'х'], ['ts', 'ц'], ['iy', 'ий'], ...'a а b б v в g г d д e е z з i и y й k к l л m м n н o о p п r р s с t т u у f ф h х c к w в q к j ж'.split(' ').reduce((a, x, i, arr) => (i % 2 ? a : [...a, [x, arr[i + 1]]]), [])];
export function translit(w) {
  let out = '', i = 0;
  while (i < w.length) { const t = TR.find(([l]) => w.startsWith(l, i)); out += t ? t[1] : w[i]; i += t ? t[0].length : 1; }
  return out;
}
export function nameStems(u) {
  const out = new Set();
  const first = norm(String(u.full_name).split(/\s+/)[0] || '');
  const add = f => { out.add(f); if (/[аяйь]$/.test(f) && f.length > 3) out.add(f.slice(0, -1)); };
  if (first) {
    add(first);
    if (/^[a-z]+$/.test(first)) add(translit(first));
  }
  for (const a of String(u.aliases || '').split(',').map(x => norm(x.trim())).filter(Boolean)) out.add(a);
  if (u.username) out.add(norm(u.username));
  return [...out];
}

// Ищет людей в тексте. Возвращает список совпадений по порядку появления.
export function findPeople(text, users) {
  const words = [...norm(text).matchAll(/[a-zа-яўқғҳʻ'@]+/gi)].map(m => ({ w: m[0].replace(/^@/, ''), i: m.index }));
  const hits = [];
  // @ник в Telegram (с цифрами: @vmamedov19) — точное совпадение с username.
  for (const m of String(text).matchAll(/@([A-Za-z0-9_]{4,})/g)) {
    const u = users.find(x => x.username && x.username.toLowerCase() === m[1].toLowerCase());
    if (u && !hits.some(h => h.user.tg_id === u.tg_id)) hits.push({ user: u, i: m.index });
  }
  for (const u of users) {
    if (hits.some(h => h.user.tg_id === u.tg_id)) continue;
    for (const st of nameStems(u)) {
      const w = words.find(x => x.w === st || (x.w.startsWith(st) && x.w.length - st.length <= 3 && st.length >= 4));
      if (w) { hits.push({ user: u, i: w.i }); break; }
    }
  }
  return hits.sort((a, b) => a.i - b.i);
}

export function findStation(text, stationIds = []) {
  const m = text.match(/energo\s*[-№#]?\s*(\d{1,3})/i) || text.match(/(?:станци[яюие]|stansiya)\s*(?:№\s*)?(\d{1,3})\b/i);
  if (!m) return null;
  const id = 'EnerGo ' + Number(m[1]);
  if (!stationIds.length || stationIds.includes(id)) return id;
  const range = stationIds.find(s => { const r = s.match(/EnerGo (\d+)[–-](\d+)/); return r && +m[1] >= +r[1] && +m[1] <= +r[2]; });
  return range || id;
}

// Срок. now — миллисекунды UTC. Возвращает ISO UTC и признак «срок указан явно».
export function parseDue(text, now = Date.now()) {
  const s = norm(text);
  const local = new Date(now + TZ_OFFSET_H * 3600e3); // «часы Ташкента» в полях UTC
  let day = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()));
  let explicit = false, hh = 18, mm = 0, dayGiven = false;
  if (/послезавтра|indinga/.test(s)) { day = new Date(day.getTime() + 2 * 864e5); dayGiven = explicit = true; }
  else if (/завтра|ertaga|эртага/.test(s)) { day = new Date(day.getTime() + 864e5); dayGiven = explicit = true; }
  else if (/сегодня|bugun|бугун/.test(s)) { dayGiven = explicit = true; }
  const dm = s.match(/\b(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?\b(?![:.]?\d{2}\b)/);
  if (dm && +dm[2] <= 12) {
    const y = dm[3] ? (dm[3].length === 2 ? 2000 + +dm[3] : +dm[3]) : local.getUTCFullYear();
    day = new Date(Date.UTC(y, +dm[2] - 1, +dm[1])); dayGiven = explicit = true;
  }
  const tm = s.match(/\b(\d{1,2})[:.](\d{2})\b/);
  if (tm && +tm[1] < 24 && +tm[2] < 60 && !(dm && tm.index === dm.index)) { hh = +tm[1]; mm = +tm[2]; explicit = true; }
  const inH = s.match(/через\s+(\d+)\s*(час|ч\b)/); const inD = s.match(/через\s+(\d+)\s*(дн|день|дня)/);
  if (inH) return { due: new Date(now + +inH[1] * 3600e3).toISOString(), explicit: true };
  if (inD) { day = new Date(day.getTime() + +inD[1] * 864e5); dayGiven = explicit = true; }
  let ms = day.getTime() + (hh - TZ_OFFSET_H) * 3600e3 + mm * 60e3;
  if (!dayGiven && ms <= now) ms += 864e5; // «до 18:00», а уже вечер — значит завтра
  return { due: new Date(ms).toISOString(), explicit };
}

export function parsePriority(text) {
  const s = norm(text);
  if (/\bp3\b|не\s+срочно|когда будет время|shoshilmasdan/.test(s)) return 'P3';
  if (/\bp1\b|срочно|авари|горит|tezda|shoshilinch|зудлик/.test(s)) return 'P1';
  return 'P2';
}

const TITLE_CUT = [
  /^\s*(пожалуйста,?\s*)?(поставь|поручи|назначь|создай|сделай задачу|дай задачу)\s+/i,
  /^\s*задач[уа]\s+/i,
];
export function makeTitle(text, people = []) {
  let t = ' ' + text.trim() + ' ';
  t = t.replace(/@[A-Za-z0-9_]{4,}[,:]?/g, ' '); // @ники — это исполнители, не название
  for (const r of TITLE_CUT) t = t.replace(r, ' ');
  for (const p of people) {
    for (const st of nameStems(p.user)) t = t.replace(new RegExp('(^|[\\s,])' + st + '[а-яa-z]{0,3}[,:]?(?=\\s)', 'i'), ' ');
  }
  t = t.replace(/^\s*задач[уа]\s+/i, ' ')
    .replace(/\s*,?\s*(до\s+)?(послезавтра|завтра|сегодня)(\s+(до\s+)?\d{1,2}[:.]\d{2})?/gi, ' ')
    .replace(/\s*,?\s*до\s+\d{1,2}[:.]\d{2}/gi, ' ')
    .replace(/\s*,?\s*до\s+\d{1,2}\.\d{1,2}(\.\d{2,4})?/gi, ' ')
    .replace(/\s*,?\s*через\s+\d+\s*\S+/gi, ' ')
    .replace(/\s*,?\s*(не\s+срочно|срочно)(?=[\s,.!]|$)/gi, ' ')
    .replace(/\s+([,.!])/g, '$1').replace(/\s+/g, ' ').replace(/^[\s,.:;-]+|[\s,.:;-]+$/g, '');
  if (!t) return '';
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// Намерение сообщения с учётом открытого черновика и темы последнего ответа.
export function intentOf(text, ctx = {}) {
  const s = norm(text).trim();
  if (ctx.draft) {
    if (/^(да|ага|ок|подтверждаю|верно|ha|ҳа|xa)(?=[\s,.!]|$)/.test(s)) return { kind: 'draft_confirm' };
    if (/^(нет|отмена|отменить|не надо|yo'q|йўқ|bekor)(?=[\s,.!]|$)/.test(s)) return { kind: 'draft_cancel' };
    let m = s.match(/^(исполнител[ьи]|кому|назначь на|ijrochi|поставь на)\s*[:\-]?\s*(.+)$/);
    if (m) return { kind: 'draft_edit', field: 'assignee', value: m[2] };
    m = s.match(/^(срок|muddat)\s*[:\-]?\s*(.+)$/);
    if (m) return { kind: 'draft_edit', field: 'due', value: m[2] };
    m = s.match(/^приоритет\s*[:\-]?\s*(p[123])/);
    if (m) return { kind: 'draft_edit', field: 'priority', value: m[1].toUpperCase() };
    m = s.match(/^(станция|stansiya)\s*[:\-]?\s*(.+)$/);
    if (m) return { kind: 'draft_edit', field: 'station', value: m[2] };
    m = s.match(/^(название|задача|что сделать)\s*[:\-]?\s*(.+)$/);
    if (m) return { kind: 'draft_edit', field: 'title', value: text.trim().replace(/^\S+\s*[:\-]?\s*/, '') };
    m = s.match(/^(результат)\s*[:\-]?\s*(.+)$/);
    if (m) return { kind: 'draft_edit', field: 'description', value: text.trim().replace(/^\S+\s*[:\-]?\s*/, '') };
  }
  const eg = s.match(/\beg[-\s]?0*(\d{1,6})\b/);
  if (eg) {
    const id = +eg[1];
    if (/перенаправ|переназнач|переда(й|йте|ть|м)(?![а-яё])|o'tkaz|ўтказ/.test(s)) return { kind: 'ticket_redirect', id };
    // 18.12 Анатолий: «Закрой эту задачу», «принимаю» — команда постановщика; «Что по задаче EG-27» — вопрос о статусе.
    if (/(^|[^а-яё])(закр(ой|ойте|ыть|ываем|ываю)|прими(те)?|принима(ю|ем)|принять)(?![а-яё])|yop(ing|ib qo'y)/.test(s)) return { kind: 'ticket_close', id };
    if (/^(покажи|что (с|по)|как (там|дела|с|по|идёт|идет)|какой статус|статус|где|на каком|в каком)/.test(s)) return { kind: 'ticket_show', id };
    if (/жд[её]м|блок|останов|не можем|kutyapmiz|to'xta|тўхта/.test(s)) return { kind: 'ticket_block', id };
    if (/готов|сделал|сделано|выполн|прошл|заверш|закры(л|ла|ли|та|то)(?![а-яё])|yopildi|ёпилди|провер(ил|ила|ено|ил[аи]?)(?![а-яё])|bajarildi|tayyor|тайёр|бажарилди/.test(s)) return { kind: 'ticket_done', id };
    if (/\?\s*$/.test(s) || s.replace(/\beg[-\s]?\d+\b/, '').trim().length < 3) return { kind: 'ticket_show', id };
    return { kind: 'ticket_note', id };
  }
  if (/напомина|напомнил|eslat|эслат/.test(s)) return { kind: 'reminders_q', scope: /про вс|все|hammasi/.test(s) ? 'all' : 'topic', count: /сколько|necha/.test(s) };
  if (ctx.topic && /^(про все|все|по всем|hammasi|сколько раз|а сколько)/.test(s)) return { kind: 'reminders_q', scope: 'all', count: /сколько/.test(s) };
  if (/просроч|muddati o'tgan|кечикк/.test(s)) return { kind: 'overdue' };
  if (/мои задачи|мои заявки|что у меня|mening vazifa|менинг вазифа/.test(s)) return { kind: 'my_tasks' };
  if (/сводк|отч[её]т|hisobot/.test(s)) return { kind: 'report' };
  if (/^(помощь|help|что ты умеешь|yordam)/.test(s)) return { kind: 'help' };
  return { kind: 'create' };
}
