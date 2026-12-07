// Оргструктура EnerGo (от Анатолия 07.12.2026). Используется, чтобы бот сам подставлял отдел и роль,
// когда человек нажал Start и его подтвердили. Роли: admin — всё + админка; director — видит все задачи
// (без админки); manager — руководитель отдела; employee — сотрудник.
export const DEPARTMENTS = ['Руководство', 'Операционный', 'Развитие', 'Финансы', 'Продукт/IT', 'Общее'];
export const ROSTER = [
  { names: ['анатолий', 'anatoliy', 'anatoly'], department: 'Руководство', role: 'admin' },
  { names: ['сардор', 'sardor'], department: 'Руководство', role: 'director' },
  { names: ['виктор', 'victor', 'viktor'], department: 'Операционный', role: 'admin' },
  { names: ['асадбек', 'асад', 'asadbek', 'asad'], department: 'Операционный', role: 'admin' },
  { names: ['рушана', 'rushana'], department: 'Операционный', role: 'employee' },
  { names: ['озод', 'ozod'], department: 'Развитие', role: 'manager' },
  { names: ['тимран', 'timran'], department: 'Развитие', role: 'employee' },
  { names: ['натиг', 'natig'], department: 'Развитие', role: 'employee' },
  { names: ['бахтиёр', 'бахтиер', 'баха', 'bakhtiyor', 'baxtiyor', 'bakhtiyar'], department: 'Развитие', role: 'employee' },
  { names: ['милана', 'milana'], department: 'Финансы', role: 'employee' },
  { names: ['юлия', 'yuliya', 'yulia', 'julia'], department: 'Финансы', role: 'employee' },
  { names: ['зокир', 'zokir'], department: 'Финансы', role: 'employee' },
  { names: ['алибек', 'alibek'], department: 'Продукт/IT', role: 'manager' },
];
// Совпадение по первому слову имени или username. admin из списка не выдаём автоматически: админов задаёт
// ADMIN_TELEGRAM_ID (не больше 4 человек), поэтому для них отдел подставляем, а роль — employee.
export function rosterMatch(fullName, username) {
  const words = [String(fullName || ''), String(username || '')].join(' ').toLowerCase().split(/[^a-zа-яёўқғҳ]+/i).filter(Boolean);
  const hit = ROSTER.find(r => r.names.some(n => words.includes(n)));
  if (!hit) return null;
  return { department: hit.department, role: hit.role === 'admin' ? 'employee' : hit.role };
}
