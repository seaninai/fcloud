// 英文版示例站的封面图（3.8.0）：对每个有 index.en.html 的目录截一张 1440×900，
// 缩成与中文封面同规格的 1200×750 WebP，存为 web/public/templates/<id>.en.webp。
// 用法：node scripts/template-shots-en.mjs [--ids a,b]
import { readFile, readdir, writeFile, access } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../', import.meta.url));
const publicDir = join(root, 'web/public');
const templatesDir = join(publicDir, 'templates');
const { values } = parseArgs({ options: { ids: { type: 'string' } } });
const all = [];
for (const entry of await readdir(templatesDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  try { await access(join(templatesDir, entry.name, 'index.en.html')); all.push(entry.name); } catch { /* 没有英文版 */ }
}
const ids = values.ids ? values.ids.split(',') : all;

const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.txt': 'text/plain; charset=utf-8' };
const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = resolve(publicDir, `.${path.endsWith('/') ? `${path}index.html` : path}`);
  if (!file.startsWith(publicDir + sep)) return res.writeHead(404).end();
  try { res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(await readFile(file)); }
  catch { res.writeHead(404).end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
let failed = 0;
try {
  for (const id of ids) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('response', (r) => { if (r.status() >= 400 && !r.url().endsWith('favicon.ico')) errors.push(`HTTP ${r.status()} ${r.url()}`); });
    await page.goto(`${origin}/templates/${id}/index.en.html`, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(1200);
    const cjk = await page.evaluate(() => /[一-鿿]/.test(document.body.innerText));
    if (cjk) errors.push('visible text still contains CJK');
    const png = (await page.screenshot({ animations: 'disabled' })).toString('base64');
    const webp = await page.evaluate(async (data) => {
      const img = new Image();
      img.src = `data:image/png;base64,${data}`;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = 1200; canvas.height = 750;
      canvas.getContext('2d').drawImage(img, 0, 0, 1200, 750);
      return canvas.toDataURL('image/webp', 0.82).split(',')[1];
    }, png);
    await page.close();
    if (errors.length) { failed++; console.log(`FAIL ${id}: ${errors.join(' | ')}`); continue; }
    const out = Buffer.from(webp, 'base64');
    await writeFile(join(templatesDir, `${id}.en.webp`), out);
    console.log(`${id}: ${out.length} bytes`);
  }
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
