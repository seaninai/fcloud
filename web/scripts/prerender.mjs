// vite build 之后跑：
//   dist/index.html → 复制成 dist/app.html（空壳，给 /app、/login 等其它路由用，避免先闪一下首页）
//   再把预渲染的首页 HTML 塞进 dist/index.html 的 <div id="root">
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(web, 'dist');
const ssr = join(web, 'dist-ssr');

// 预渲染固定用中文（主要用户）：Node 自带 navigator.language 是 en-US，不钉住就会渲染成英文
globalThis.localStorage = { getItem: () => 'zh', setItem: () => undefined, removeItem: () => undefined };

const { render } = await import(pathToFileURL(join(ssr, 'prerender.js')).href);
const shell = readFileSync(join(dist, 'index.html'), 'utf8');
const marker = '<div id="root"></div>';
if (!shell.includes(marker)) throw new Error('dist/index.html 里找不到 <div id="root"></div>');
const html = render();
if (html.length < 2000) throw new Error(`预渲染结果太短（${html.length} 字符），可能出错了`);
writeFileSync(join(dist, 'app.html'), shell);
writeFileSync(join(dist, 'index.html'), shell.replace(marker, `<div id="root">${html}</div>`));
rmSync(ssr, { recursive: true, force: true });
console.log(`prerendered / (${html.length} chars) → dist/index.html; shell → dist/app.html`);
