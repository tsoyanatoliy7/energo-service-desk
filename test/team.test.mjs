import test from 'node:test';
import assert from 'node:assert/strict';
import { rosterMatch } from '../src/team.mjs';
import { canRead } from '../src/db.mjs';
test('Оргструктура: отдел и роль по имени, admin автоматически не выдаётся', () => {
  assert.deepEqual(rosterMatch('Озод Ходжаев'), { department: 'Развитие', role: 'manager' });
  assert.deepEqual(rosterMatch('Sardor'), { department: 'Руководство', role: 'director' });
  assert.deepEqual(rosterMatch('Some One', 'milana_fin'), { department: 'Финансы', role: 'employee' });
  assert.deepEqual(rosterMatch('Милана'), { department: 'Финансы', role: 'employee' });
  assert.deepEqual(rosterMatch('Victor'), { department: 'Операционный', role: 'employee' });
  assert.equal(rosterMatch('Незнакомец'), null);
});
test('director видит любую задачу', () => {
  assert.ok(canRead({ role: 'director', tg_id: 5 }, { assignee_id: 1, author_id: 2, assignee_department: 'Финансы' }));
  assert.ok(!canRead({ role: 'employee', tg_id: 5, department: 'Финансы' }, { assignee_id: 1, author_id: 2, assignee_department: 'Финансы' }));
});
