import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../', import.meta.url));
const publicDir = join(root, 'web/public/templates');
const { values } = parseArgs({
  options: {
    ids: { type: 'string' }, evidence: { type: 'string' }, collage: { type: 'string' },
    'collage-only': { type: 'boolean' },
  },
});
const registry = await readFile(join(root, 'web/src/workbench/templates.ts'), 'utf8');
const templateIds = [...registry.matchAll(/image: '\/templates\/([\w-]+)\.webp'/g)].map((match) => match[1]);
const placeholders = [...registry.matchAll(/\[[^\[\]\n]+\]/g)].map((match) => match[0])
  .filter((text) => /[\u3400-\u9fff]/.test(text));
const availability = await readFile(join(root, 'web/src/workbench/template-demos.ts'), 'utf8');
const published = new Set([...availability.matchAll(/'([\w-]+)'/g)].map((match) => match[1]));
const ids = values.ids?.split(',') ?? templateIds.filter((id) => published.has(id));
if (values['collage-only'] && !values.collage) throw new Error('Provide --collage with --collage-only.');
if (!ids.length || new Set(ids).size !== ids.length || ids.some((id) => !templateIds.includes(id))) {
  throw new Error('Provide unique template IDs from the preview registry.');
}

async function sourceBytes(directory) {
  let total = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) total += await sourceBytes(path);
    else total += (await stat(path)).size;
  }
  return total;
}

const sourceDirs = [...ids];
if (ids.some((id) => id.startsWith('deck-'))) sourceDirs.push('_deck');
const bytes = await Promise.all(sourceDirs.map((id) => sourceBytes(join(publicDir, id))));
const totalBytes = bytes.reduce((sum, size) => sum + size, 0);
if (totalBytes > 1_500_000) throw new Error(`Demo source exceeds 1.5 MB: ${totalBytes} bytes.`);
console.log(`Demo source: ${totalBytes} bytes (${ids.length} templates).`);

const evidence = values.evidence && resolve(values.evidence);
if (evidence) await mkdir(evidence, { recursive: true });
const mediaTypes = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webp': 'image/webp', '.jpg': 'image/jpeg',
};
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, origin);
    if (url.pathname === '/favicon.ico') {
      response.writeHead(204).end();
      return;
    }
    if (!url.pathname.startsWith('/templates/')) {
      response.writeHead(404).end();
      return;
    }
    const pathname = decodeURIComponent(url.pathname.slice('/templates/'.length));
    const file = resolve(publicDir, pathname.endsWith('/') ? join(pathname, 'index.html') : pathname);
    if (!file.startsWith(publicDir + sep)) {
      response.writeHead(404).end();
      return;
    }
    const source = await readFile(file);
    response.writeHead(200, { 'content-type': mediaTypes[extname(file)] ?? 'application/octet-stream' });
    response.end(source);
  } catch {
    response.writeHead(404).end();
  }
});
let browser;
let origin;

async function swipeStage(page, stage) {
  const { x, y, width, height } = await stage.boundingBox();
  const session = await page.context().newCDPSession(page);
  try {
    for (const [type, positions] of [
      ['touchStart', [0.8]], ['touchMove', [0.65]], ['touchMove', [0.4]], ['touchMove', [0.2]], ['touchEnd', []],
    ]) {
      const touchPoints = positions.map((position) => ({ x: x + width * position, y: y + height * 0.55 }));
      await session.send('Input.dispatchTouchEvent', { type, touchPoints });
    }
  } finally {
    await session.detach();
  }
}

async function checkSlides(page, id, width, failures) {
  const stage = page.locator('[data-stage]');
  const visibleSlide = stage.locator('[data-slide]:visible');
  const slideCount = await stage.locator('[data-slide]').count();
  await page.waitForURL('**/#/1', { timeout: 5000 });
  await page.keyboard.press('ArrowLeft');
  if (!page.url().endsWith('#/1')) failures.push('Previous from cover leaves page range');

  for (let slide = 1; slide <= slideCount; slide++) {
    await page.waitForURL(`**/#/${slide}`, { timeout: 5000 });
    const bounds = await stage.boundingBox();
    const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth);
    if (!bounds || Math.abs(bounds.width - bounds.height * 16 / 9) > 2 || pageWidth > width
      || await visibleSlide.count() !== 1) failures.push(`Slide ${slide}: invalid 16:9 layout or visibility`);

    const content = await visibleSlide.innerText();
    if (!content.trim() || /Lorem ipsum/i.test(content) || placeholders.some((word) => content.includes(word))) {
      failures.push(`Slide ${slide}: missing content or unresolved placeholder`);
    }
    const clippedText = await visibleSlide.evaluate((element) => {
      const { left, right, top, bottom } = element.closest('[data-stage]').getBoundingClientRect();
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent.trim() || node.parentElement.closest('[aria-hidden="true"], svg title, svg desc')) continue;
        range.selectNodeContents(node);
        const clipped = [...range.getClientRects()].some((rect) => rect.width > 0 && rect.height > 0
          && (rect.left < left - 2 || rect.right > right + 2 || rect.top < top - 2 || rect.bottom > bottom + 2));
        if (clipped) return node.textContent.trim();
      }
      return null;
    });
    if (clippedText) failures.push(`Slide ${slide}: text outside the stage (${clippedText})`);
    if (evidence && width !== 375 && slide > 1) {
      await page.screenshot({ animations: 'disabled', path: join(evidence, `${id}-${width}-slide-${slide}.png`) });
    }
    if (slide === 1) {
      await page.keyboard.press('ArrowRight');
      await page.waitForURL('**/#/2', { timeout: 5000 });
      const second = await visibleSlide.innerText();
      await page.reload();
      if (content === second || await visibleSlide.innerText() !== second) failures.push('Slide text or hash reload failed');
    } else if (slide < slideCount) {
      await page.locator('[data-next]').click({ timeout: 5000 });
    }
  }
  await page.keyboard.press('ArrowRight');
  if (!page.url().endsWith(`#/${slideCount}`)) failures.push('Next from final slide leaves page range');
  await page.keyboard.press('ArrowLeft');
  await page.waitForURL(`**/#/${slideCount - 1}`, { timeout: 5000 });

  await page.goto(new URL(`/templates/${id}/#/1`, origin).href);
  if (width < 500) {
    await swipeStage(page, stage);
  } else {
    await stage.click({ position: { x: 8, y: 8 } });
  }
  await page.waitForURL('**/#/2', { timeout: 5000 });
  await page.keyboard.press('Space');
  await page.waitForURL('**/#/3', { timeout: 5000 });
  await page.locator('[data-prev]').click({ timeout: 5000 });
  await page.waitForURL('**/#/2', { timeout: 5000 });
  await page.goBack();
  await page.waitForURL('**/#/3', { timeout: 5000 });
}

async function capture(id, width, height, output) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, reducedMotion: 'reduce', isMobile: width < 500, hasTouch: width < 500 });
  const failures = [];
  page.on('console', (message) => { if (message.type() === 'error') failures.push(message.text()); });
  page.on('pageerror', (error) => failures.push(error.message));
  page.on('requestfailed', (request) => failures.push(`Request failed: ${request.url()}`));
  page.on('response', (response) => { if (response.status() >= 400) failures.push(`HTTP ${response.status()}: ${response.url()}`); });
  await page.route('**/*', (route) => {
    const target = new URL(route.request().url());
    const insideDemo = target.pathname.startsWith(`/templates/${id}/`);
    const deckNavigation = id.startsWith('deck-') && target.pathname === '/templates/_deck/navigation.js';
    if (target.origin === origin && (insideDemo || deckNavigation || target.pathname === '/favicon.ico')) {
      return route.continue();
    }
    failures.push(`Request outside demo: ${target.href}`);
    return route.abort();
  });
  try {
    await page.goto(new URL(`/templates/${id}/`, origin).href, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    const layout = await page.evaluate(() => ({
      viewport: window.innerWidth,
      width: document.documentElement.scrollWidth,
      title: document.title,
      text: document.body.innerText,
    }));
    if (layout.viewport !== width || layout.width > width) failures.push(`Horizontal overflow: viewport ${layout.viewport}, document ${layout.width}`);
    if (!layout.title || !layout.text.trim() || /Lorem ipsum/i.test(layout.text)
      || placeholders.some((placeholder) => layout.text.includes(placeholder))) {
      failures.push('Missing content or unresolved placeholder');
    }
    const png = await page.screenshot({ animations: 'disabled' });
    if (output) await writeFile(output, png);
    if (id.startsWith('deck-')) await checkSlides(page, id, width, failures);
    if (failures.length) throw new Error(`${id} at ${width}px: ${failures.join(' | ')}`);
    return png;
  } finally {
    await page.close();
  }
}

const asImage = (buffer, type) => `data:image/${type};base64,${buffer.toString('base64')}`;

async function renderImage(page, { sources, cellWidth, cellHeight, columns, spacing, mime }) {
  const encoded = await page.evaluate(async (options) => {
    const { sources, cellWidth, cellHeight, columns, spacing, mime } = options;
    const canvas = document.createElement('canvas');
    canvas.width = columns * cellWidth + (columns + 1) * spacing;
    canvas.height = Math.ceil(sources.length / columns) * cellHeight + (Math.ceil(sources.length / columns) + 1) * spacing;
    const context = canvas.getContext('2d');
    context.imageSmoothingQuality = 'high';
    context.fillStyle = '#eeedf1';
    context.fillRect(0, 0, canvas.width, canvas.height);
    for (const [index, source] of sources.entries()) {
      const image = new Image();
      image.src = source;
      await image.decode();
      context.drawImage(image, spacing + index % columns * (cellWidth + spacing), spacing + Math.floor(index / columns) * (cellHeight + spacing), cellWidth, cellHeight);
    }
    return canvas.toDataURL(mime, 0.8).split(',')[1];
  }, { sources, cellWidth, cellHeight, columns, spacing, mime });
  return Buffer.from(encoded, 'base64');
}

try {
  await new Promise((listening, reject) => {
    server.once('error', reject);
    server.listen(0, 'localhost', listening);
  });
  const { address, family, port } = server.address();
  origin = `http://${family === 'IPv6' ? `[${address}]` : address}:${port}`;
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  const encoder = await browser.newPage();
  for (const id of values['collage-only'] ? [] : ids) {
    const desktop = await capture(id, 1440, 900, evidence && join(evidence, `${id}-1440.png`));
    await capture(id, 390, 844, evidence && join(evidence, `${id}-390.png`));
    await capture(id, 375, 812, evidence && join(evidence, `${id}-375.png`));
    const thumb = await renderImage(encoder, { sources: [asImage(desktop, 'png')], cellWidth: 1200, cellHeight: 750, columns: 1, spacing: 0, mime: 'image/webp' });
    if (thumb.subarray(8, 12).toString() !== 'WEBP' || thumb.length > 150_000) {
      throw new Error(`${id}: WebP Q80 is invalid or above 150 KB (${thumb.length} bytes).`);
    }
    await writeFile(join(publicDir, `${id}.webp`), thumb);
    console.log(`${id}: 1440 / 390 / 375 passed, WebP ${thumb.length} bytes.`);
  }
  if (values.collage) {
    const sources = await Promise.all(ids.map(async (id) => asImage(await readFile(join(publicDir, `${id}.webp`)), 'webp')));
    const collage = await renderImage(encoder, { sources, cellWidth: 360, cellHeight: 225, columns: 4, spacing: 14, mime: 'image/png' });
    await writeFile(resolve(values.collage), collage);
  }
} finally {
  await browser?.close();
  if (server.listening) await new Promise((closed) => server.close(closed));
}
