// Счета и оплаты ведёт только бот оплат (EnerGoDoc на energoexpress.uz). Решение Анатолия 07.12.2026:
// Service Desk по счетам людям не пишет и задач не заводит. Если бот оплат уже писал ответственному,
// Service Desk кладёт номер карточки в очередь KV сайта docs:nudgeq (и метку docs:nudge:<id> на 4 часа);
// сайт (ежеминутный cron, src/docs-bot.mjs runNudges) сам шлёт напоминание ботом оплат.
const PAY_RE = /((?<![а-яё])сч[её]т(?:а|у|ом|е|ы|ов|ам|ами|ах)?(?![а-яё])|сч[её]т-?фактур|(?<![а-яё])с\/ф(?![а-яё])|оплат|(?<![а-яё])плат[её]ж|перечисл|to['ʻ’`]?lov|hisob-?faktura|invoice)/i;
export const isPayment = text => PAY_RE.test(String(text || ''));
export const NUDGE_GAP_S = 4 * 3600;
const TURN = { new: ['Виктор или Сардор', 'на согласовании'], q: ['автор счёта', 'есть вопрос'], ok: ['Милана', 'согласовано, ждёт приёма в оплату'], accept: ['Милана', 'принято в оплату, ждёт оплаты'] };
const KIND = { new: 'new', ok: 'ok' }; // какие уведомления шлёт бот оплат (docs:ntf:<id>:<kind>)
const fmtD = s => { const d = new Date(s * 1000 + 5 * 3600e3); const p = n => String(n).padStart(2, '0'); return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}`; };
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

// Ищем счёт по номеру с/ф (3+ цифр из текста) или по номеру карточки.
export function findCard(view, text) {
  const nums = String(text).match(/\d{3,}/g) || [];
  if (!nums.length || !view?.cards) return null;
  const open = view.cards.filter(c => !c.archive);
  for (const n of nums) {
    const c = open.find(c => String(c.sf || '').replace(/\D/g, '') === n) || open.find(c => String(c.id) === n);
    if (c) return c;
  }
  return null;
}

export async function handlePayment(env, u, text, now = Date.now() / 1000) {
  const bot = env.PAY_BOT_USERNAME ? '@' + env.PAY_BOT_USERNAME : 'бот оплат';
  const base = `💳 Счета и оплаты ведёт ${bot} (EnerGoDoc), задачу здесь не создаю, чтобы не было дублей.`;
  const kv = env.SITE_DATA;
  const view = kv ? await kv.get('docs:view', 'json').catch(() => null) : null;
  const c = findCard(view, text);
  if (!c) return `${base}\nНовый счёт загрузите в группу оплат. Если счёт уже там, напишите его номер: «счёт 1234», я узнаю, у кого он.`;
  const t = TURN[c.st];
  const name = `Счёт${c.sf ? ' №' + esc(c.sf) : ''}${c.title ? ' · ' + esc(c.title).slice(0, 80) : ''}`;
  if (!t) return `${base}\n${name}: уже не в работе (оплачен или в архиве).`;
  const head = `${base}\n${name}: ${t[1]} у ${t[0]} с ${fmtD(c.d)}.`;
  const kind = KIND[c.st];
  if (!kind || !(await kv.get(`docs:ntf:${c.id}:${kind}`))) return `${head}\nБот оплат ещё не писал ответственному, он сделает это сам.`;
  const busy = await kv.get(`docs:nudge:${c.id}`);
  if (busy) return `${head}\nБот оплат уже напоминал недавно, следующее напоминание не раньше чем через 4 часа.`;
  await kv.put(`docs:nudge:${c.id}`, JSON.stringify({ by: u.full_name, at: now }), { expirationTtl: NUDGE_GAP_S });
  const q = (await kv.get('docs:nudgeq', 'json').catch(() => null)) || [];
  if (!q.some(x => x.id === c.id)) q.push({ id: c.id, by: String(u.full_name || '').slice(0, 60) });
  await kv.put('docs:nudgeq', JSON.stringify(q.slice(-50)), { expirationTtl: 86400 });
  return `${head}\nПопросил бота оплат напомнить ответственному.`;
}
