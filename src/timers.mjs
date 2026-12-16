// Два таймера задачи (Анатолий 16.12): 1) от постановки до выполнения; 2) от принятия исполнителем до выполнения.
// Принятие = первое действие исполнителя из «Новая» (кнопка «Принял в работу», сдача, блокер, ответ в приёме).
// Выполнение = последняя сдача на проверку (возврат в работу таймеры продолжает); без сдачи — момент закрытия.
// Считаем календарное время. Отменённая задача таймеры не показывает.
export const TIMER_MIGRATIONS = [
  'ALTER TABLE tickets ADD COLUMN accepted_at TEXT',
  'ALTER TABLE tickets ADD COLUMN done_at TEXT',
];
// Разово заполнить старые задачи по журналу событий.
const BACKFILL = [
  `UPDATE tickets SET accepted_at=(SELECT MIN(e.created_at) FROM events e WHERE e.ticket_id=tickets.id AND e.event_type IN ('take','review','block','accept'))
     WHERE accepted_at IS NULL`,
  `UPDATE tickets SET accepted_at=updated_at WHERE accepted_at IS NULL AND status IN ('in_progress','review')`,
  `UPDATE tickets SET done_at=(SELECT MAX(e.created_at) FROM events e WHERE e.ticket_id=tickets.id AND e.event_type='review'
       AND NOT EXISTS (SELECT 1 FROM events r WHERE r.ticket_id=e.ticket_id AND r.event_type='return' AND r.id>e.id))
     WHERE done_at IS NULL AND status IN ('review','closed')`,
  `UPDATE tickets SET done_at=COALESCE(closed_at, updated_at) WHERE done_at IS NULL AND (status='review' OR (status='closed' AND COALESCE(block_reason,'')!='отменено'))`,
];
export async function timersSchema(env) {
  for (const sql of TIMER_MIGRATIONS) await env.DB.prepare(sql).run().catch(() => {}); // колонка уже есть
  const done = await env.DB.prepare("SELECT value FROM settings WHERE key='timers_backfill'").first().catch(() => null);
  if (done) return;
  for (const sql of BACKFILL) await env.DB.prepare(sql).run();
  await env.DB.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('timers_backfill',?)").bind(new Date().toISOString()).run();
}

const ms = s => (s ? new Date(s).getTime() : NaN);
const cancelled = t => t.status === 'closed' && t.block_reason === 'отменено';
/** {total, work, running, accepted} в миллисекундах; work = null, пока не принята. */
export function timers(t, now = Date.now()) {
  if (!t || cancelled(t)) return null;
  const end = t.done_at ? ms(t.done_at) : (t.status === 'closed' && t.closed_at ? ms(t.closed_at) : now);
  const running = !t.done_at && t.status !== 'closed';
  const total = Math.max(0, end - ms(t.created_at));
  const work = t.accepted_at ? Math.max(0, end - ms(t.accepted_at)) : null;
  return { total, work, running };
}
export function dur(x) {
  if (x == null || !isFinite(x)) return '—';
  const m = Math.round(x / 6e4);
  if (m < 60) return `${m} мин`;
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  return d ? `${d} д ${h} ч` : `${h} ч ${mm} мин`;
}
/** Две строки для карточки в Telegram. */
export function timersText(t, now = Date.now()) {
  const x = timers(t, now);
  if (!x) return '';
  const tail = x.running ? ' (идёт)' : '';
  return `\n⏱ С постановки: ${dur(x.total)}${tail}\n⏱ С принятия: ${x.work == null ? 'ещё не принята' : dur(x.work) + tail}`;
}
/** Средние по выполненным задачам (для отчётов). */
export function avgTimers(rows) {
  const xs = rows.map(t => timers(t)).filter(x => x && !x.running);
  if (!xs.length) return null;
  const w = xs.filter(x => x.work != null);
  return { n: xs.length, total: xs.reduce((s, x) => s + x.total, 0) / xs.length, work: w.length ? w.reduce((s, x) => s + x.work, 0) / w.length : null };
}
