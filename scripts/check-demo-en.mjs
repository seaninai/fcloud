// 检查每个示例网站的英文版：存在、无中文、标签结构与中文版一致
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const root = 'web/public/templates';
const CJK = /[\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF]/;
const tags = (html) => (html.match(/<\/?[a-zA-Z][a-zA-Z0-9-]*/g) || []).join(' ');
let bad = 0;
for (const id of readdirSync(root)) {
  if (id.startsWith('_') || id.startsWith('deck-')) continue;
  const zh = join(root, id, 'index.html');
  if (!existsSync(zh) || !CJK.test(readFileSync(zh, 'utf8'))) continue;
  const en = join(root, id, 'index.en.html');
  if (!existsSync(en)) { console.log(`MISSING ${en}`); bad++; continue; }
  const enHtml = readFileSync(en, 'utf8');
  if (!/<html[^>]*lang="en"/.test(enHtml)) { console.log(`NO lang="en" ${en}`); bad++; }
  if (tags(enHtml) !== tags(readFileSync(zh, 'utf8'))) { console.log(`TAG STRUCTURE DIFFERS ${en}`); bad++; }
  const refs = [...enHtml.matchAll(/(?:src|href)="([^"]+\.(?:js|css|txt))"/g)].map((m) => m[1]);
  for (const f of [en, ...refs.filter((r) => !r.startsWith('http') && !r.startsWith('/')).map((r) => join(root, id, r))]) {
    if (!existsSync(f)) { console.log(`REF MISSING ${f}`); bad++; continue; }
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (CJK.test(line)) { console.log(`CJK ${f}:${i + 1}: ${line.trim().slice(0, 80)}`); bad++; }
    });
  }
}
console.log(bad ? `FAIL (${bad})` : 'OK');
process.exit(bad ? 1 : 0);
