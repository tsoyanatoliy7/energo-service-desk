import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDue, findStation, detectLang, intentOf, parsePriority } from '../src/nlu.mjs';

// 04.12.2026 10:00 по Ташкенту = 05:00 UTC
const NOW = Date.UTC(2026, 11, 4, 5, 0);
const tash = iso => { const d = new Date(new Date(iso).getTime() + 5 * 3600e3); return d.toISOString().slice(0, 16).replace('T', ' '); };

test('parseDue', () => {
  assert.equal(tash(parseDue('до завтра 18:00', NOW).due), '2026-12-05 18:00');
  assert.equal(tash(parseDue('сегодня до 15:30', NOW).due), '2026-12-04 15:30');
  assert.equal(tash(parseDue('до 10.12', NOW).due), '2026-12-10 18:00');
  assert.equal(tash(parseDue('послезавтра', NOW).due), '2026-12-06 18:00');
  assert.equal(tash(parseDue('через 3 часа', NOW).due), '2026-12-04 13:00');
  assert.equal(tash(parseDue('ertaga', NOW).due), '2026-12-05 18:00');
  assert.equal(parseDue('просто проверь', NOW).explicit, false);
  // вечером «до 9:00» без дня — это завтра
  assert.equal(tash(parseDue('до 9:00', Date.UTC(2026, 11, 4, 15)).due), '2026-12-05 09:00');
});
test('findStation', () => {
  assert.equal(findStation('на EnerGo 17 не работает', ['EnerGo 17']), 'EnerGo 17');
  assert.equal(findStation('станция 5'), 'EnerGo 5');
  assert.equal(findStation('без станции'), null);
});
test('язык и приоритет', () => {
  assert.equal(detectLang('Ertaga stansiyani tekshir'), 'uz-lat');
  assert.equal(detectLang('Эртага қилинг'), 'uz-cyr');
  assert.equal(detectLang('Проверь станцию'), 'ru');
  assert.equal(parsePriority('срочно'), 'P1');
  assert.equal(parsePriority('не срочно'), 'P3');
});
test('намерения', () => {
  assert.deepEqual(intentOf('По EG-0042 ждём запчасть'), { kind: 'ticket_block', id: 42 });
  assert.deepEqual(intentOf('по eg 7 готово'), { kind: 'ticket_done', id: 7 });
  assert.equal(intentOf('А ты напоминал?').kind, 'reminders_q');
  assert.equal(intentOf('исполнитель Камила', { draft: {} }).kind, 'draft_edit');
  assert.equal(intentOf('исполнитель Камила').kind, 'create');
});
test('да / нет при черновике (кириллица без \\b)', () => {
  assert.equal(intentOf('да', { draft: {} }).kind, 'draft_confirm');
  assert.equal(intentOf('Да, верно', { draft: {} }).kind, 'draft_confirm');
  assert.equal(intentOf('нет', { draft: {} }).kind, 'draft_cancel');
  assert.equal(intentOf('данные по станции', { draft: {} }).kind, 'create');
});
