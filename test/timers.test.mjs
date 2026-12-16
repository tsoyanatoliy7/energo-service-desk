import test from 'node:test';
import assert from 'node:assert/strict';
import { timers, timersText, dur, avgTimers, timersSchema } from '../src/timers.mjs';
import { makeEnv } from './fake.mjs';
import { ensureSchema } from '../src/db.mjs';

const T0 = Date.parse('2026-12-10T04:00:00Z');
const at = h => new Date(T0 + h * 36e5).toISOString();

test('Таймеры: не принята — идёт только «с постановки»', () => {
  const t = { status: 'new', created_at: at(0) };
  const x = timers(t, T0 + 5 * 36e5);
  assert.equal(x.total, 5 * 36e5); assert.equal(x.work, null); assert.ok(x.running);
  assert.match(timersText(t, T0 + 5 * 36e5), /С постановки: 5 ч 0 мин \(идёт\)\n⏱ С принятия: ещё не принята/);
});
test('Таймеры: принята через 3 ч, сдана через 27 ч → 1 д 3 ч и 1 д 0 ч, останавливаются', () => {
  const t = { status: 'review', created_at: at(0), accepted_at: at(3), done_at: at(27) };
  const x = timers(t, T0 + 100 * 36e5);
  assert.equal(dur(x.total), '1 д 3 ч'); assert.equal(dur(x.work), '1 д 0 ч'); assert.ok(!x.running);
});
test('Таймеры: отменённая задача без таймеров; средние по выполненным', () => {
  assert.equal(timers({ status: 'closed', block_reason: 'отменено', created_at: at(0) }), null);
  const av = avgTimers([{ status: 'closed', created_at: at(0), accepted_at: at(1), done_at: at(5) }, { status: 'closed', created_at: at(0), accepted_at: at(2), done_at: at(3) }, { status: 'new', created_at: at(0) }]);
  assert.equal(av.n, 2); assert.equal(av.total, 4 * 36e5); assert.equal(av.work, 2.5 * 36e5);
});
test('Старые задачи заполняются по журналу событий один раз', async () => {
  const { env } = makeEnv();
  await ensureSchema(env);
  const db = env.DB;
  await db.prepare("INSERT INTO users(tg_id,full_name,role,created_at) VALUES(1,'A','admin',?)").bind(at(0)).run();
  await db.prepare("INSERT INTO tickets(id,title,description,due_at,author_id,assignee_id,status,created_at,updated_at,closed_at) VALUES(7,'x','y',?,1,1,'closed',?,?,?)").bind(at(48), at(0), at(30), at(30)).run();
  for (const [ty, h] of [['created', 0], ['take', 2], ['review', 10], ['return', 12], ['review', 20], ['accept', 30]])
    await db.prepare('INSERT INTO events(ticket_id,actor_id,event_type,created_at) VALUES(7,1,?,?)').bind(ty, at(h)).run();
  await db.prepare("DELETE FROM settings WHERE key='timers_backfill'").run();
  await db.prepare('UPDATE tickets SET accepted_at=NULL, done_at=NULL').run();
  await timersSchema(env);
  const t = await db.prepare('SELECT * FROM tickets WHERE id=7').first();
  assert.equal(t.accepted_at, at(2)); assert.equal(t.done_at, at(20));
});
