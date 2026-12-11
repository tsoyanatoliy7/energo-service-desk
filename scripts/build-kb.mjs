// Собирает kb/*.md в src/kb-data.mjs (статьи базы знаний Service Desk). Запуск: node scripts/build-kb.mjs
import { readFileSync, writeFileSync } from 'node:fs';
const files = [['kc-faq.md', 'Обращения клиентов'], ['station-codes.md', 'Статусы станций'], ['owners.md', 'Кто за что отвечает']];
const arts = [];
for (const [f, section] of files) {
  const md = readFileSync(new URL('../kb/' + f, import.meta.url), 'utf8');
  const parts = md.split(/\n(?=## )/);
  const intro = parts[0].replace(/^# .*\n/, '').trim();
  const items = parts.slice(1);
  if (!items.length) { arts.push({ slug: f.replace('.md', ''), section, title: section, body: intro }); continue; }
  if (intro) arts.push({ slug: f.replace('.md', '') + '-0', section, title: section + ': общее', body: intro });
  items.forEach((p, i) => {
    const title = p.split('\n')[0].replace(/^##\s*(\d+\.\s*)?/, '').replace(/\s+—\s+[\d\s]+заяв\S*$/, '').trim();
    const body = p.split('\n').slice(1).join('\n').trim();
    const owner = (body.match(/^Владелец:\s*(.+)$/m) || [])[1] || null;
    arts.push({ slug: `${f.replace('.md', '')}-${i + 1}`, section, title, owner, body });
  });
}
const ver = arts.length + '-' + [...JSON.stringify(arts)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(36);
writeFileSync(new URL('../src/kb-data.mjs', import.meta.url), `// Сгенерировано scripts/build-kb.mjs из kb/*.md — не править руками.\nexport const KB_VER = ${JSON.stringify(ver)};\nexport const KB = ${JSON.stringify(arts, null, 1)};\n`);
console.log(arts.length, 'статей', ver);
