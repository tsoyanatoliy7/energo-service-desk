// Поддельные D1 (на node:sqlite) и Telegram для локальных тестов.
import { DatabaseSync } from 'node:sqlite';
export function fakeD1() {
  const db = new DatabaseSync(':memory:');
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    async run() { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return { results: db.prepare(sql).all(...args) }; },
  });
  return { prepare: sql => stmt(sql), _db: db };
}
export function makeEnv() {
  const sent = [];
  const env = {
    DB: fakeD1(), ADMIN_TELEGRAM_ID: '1',
    TG_FAKE: async (method, body) => { sent.push({ method, ...body }); return { ok: true, result: { message_id: sent.length } }; },
  };
  return { env, sent };
}
let uid = 1000;
export const msg = (from, text) => ({ update_id: ++uid, message: { message_id: uid, from: { id: from.id, first_name: from.name }, chat: { id: from.id, type: 'private' }, text } });
export const cb = (from, data) => ({ update_id: ++uid, callback_query: { id: 'q' + uid, from: { id: from.id, first_name: from.name }, data, message: { message_id: 1, chat: { id: from.id, type: 'private' } } } });
