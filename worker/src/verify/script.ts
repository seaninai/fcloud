// 在沙箱内跑的浏览器验收脚本（issue #40）。
//
// 为什么是「一段自包含的 Node 脚本」而不是 worker 里的库：
//   - worker 只能通过 CONTRACTS §9 的 Sandbox 接口操作沙箱（exec / writeFile / readFile）；
//     把脚本写进沙箱再 exec 运行，是既有的、已经过测试的路径。
//   - 沙箱镜像里已有 chromium（CHROME_PATH=/usr/bin/chromium），**没有** playwright / puppeteer。
//     Node 22 自带 fetch 和 WebSocket，直接用 CDP（Chrome DevTools Protocol）驱动，
//     不往沙箱里装任何新依赖 —— npm install 在任务里既慢又容易炸。
//   - 脚本只用 node: 内置模块，落盘就能跑。
//
// 输出约定：结果 JSON 打到 stdout 的一行 `VERIFY_RESULT: {...}`；
// 截图写到 VERIFY_SHOT_DIR，由调用方 readFile 取走再上传 S3。

/** 脚本落盘路径（沙箱内）。 */
export const VERIFY_SCRIPT_PATH = '/tmp/.fcloud-verify.mjs';
/** 结果前缀：worker 从 stdout 找这一行解析 JSON。 */
export const VERIFY_RESULT_PREFIX = 'VERIFY_RESULT:';
/** 截图输出目录（沙箱内）。 */
export const VERIFY_SHOT_DIR = '/tmp/.fcloud-shots';
/** 静态服务默认端口（模拟线上 /p/<id>/ 前缀）。 */
export const VERIFY_PORT = 8123;

/**
 * 截图高度上限（CSS px）。
 *
 * 2026-12-06 内存调查：原来上限是 8000 且 `scale: 1`，1440×8000 的位图约 46MB，
 * 加上 PNG 编码缓冲，两遍视口（桌面 + 手机）叠加可以把 build 沙箱（512Mi）顶到正好 512Mi
 * （线上有一条成功任务的 memory.peak 就是这个数）。截图只给人看，不参与任何判定，所以封顶。
 */
export const SHOT_MAX_HEIGHT = 3000;
/** 截图缩放（0.5 = 宽高各一半，位图内存降到 1/4）。同样不影响判定。 */
export const SHOT_SCALE = 0.5;

export interface VerifyScriptOptions {
  port: number;
  /** 挂载前缀，模拟线上 /p/<taskId>/（能抓出绝对路径 404）。 */
  basePath: string;
  /** 要验收的页面（通常 '/index.html'）。 */
  page: string;
  viewports: Array<{ name: 'desktop' | 'mobile'; width: number; height: number }>;
  checkLinks: boolean;
}

/**
 * 生成脚本源码。字符串会被原样写进沙箱，所以里面**不能**引用 worker 的模块、不能有 TS 语法。
 */
export function buildVerifyScript(opts: VerifyScriptOptions): string {
  const config = JSON.stringify({
    port: opts.port,
    basePath: opts.basePath,
    page: opts.page,
    viewports: opts.viewports,
    checkLinks: opts.checkLinks,
    shotDir: VERIFY_SHOT_DIR,
    resultPrefix: VERIFY_RESULT_PREFIX,
    // 截图降峰参数（2026-12-06）：必须经 CONFIG 注入，脚本里不能直接引用 TS 常量
    shotMaxHeight: SHOT_MAX_HEIGHT,
    shotScale: SHOT_SCALE,
  });

  return `// 自动生成：FinalCheck 浏览器验收脚本（issue #40）。只用 node: 内置模块与 Node 22 全局 API。
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { extname, join, normalize } from 'node:path';

const CONFIG = ${config};

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm',
};

const ROOT = '/workspace/dist';
const BASE = CONFIG.basePath.replace(/\\/+$/, '');
const PAGE_URL = 'http://127.0.0.1:' + CONFIG.port + BASE + CONFIG.page;

// ---------- 1. 静态服务：把 <basePath>/ 映射到 dist/ ----------

// 不在前缀下的请求一律 404：这样「绝对路径 /assets/x.js」会真的失败，
// 正好抓出模型写死根路径的问题（线上部署在 /p/<id>/ 子路径下）。
function startStaticServer() {
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const pathname = decodeURIComponent(url.pathname);
        if (pathname !== BASE && !pathname.startsWith(BASE + '/')) {
          res.statusCode = 404;
          res.end('not under base path');
          return;
        }
        let rel = pathname.slice(BASE.length);
        if (rel === '' || rel === '/') rel = '/index.html';
        const safe = normalize(rel);
        if (safe.includes('..')) { res.statusCode = 403; res.end('forbidden'); return; }
        const file = join(ROOT, safe);
        if (!file.startsWith(ROOT)) { res.statusCode = 403; res.end('forbidden'); return; }
        const body = await readFile(file);
        res.setHeader('content-type', MIME[extname(file).toLowerCase()] || 'application/octet-stream');
        res.end(body);
      } catch {
        res.statusCode = 404;
        res.end('not found');
      }
    });
    server.listen(CONFIG.port, '127.0.0.1', () => resolve(server));
  });
}

// ---------- 2. 极简 CDP 客户端（扁平会话） ----------

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.handlers = new Set();
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message || ('cdp error: ' + msg.error.code)));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const h of this.handlers) h(msg);
      }
    });
  }
  send(method, params, sessionId) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('CDP 超时：' + method)); }
      }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      const payload = { id, method, params: params || {} };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(fn) { this.handlers.add(fn); return () => this.handlers.delete(fn); }
}

async function launchChrome() {
  const bin = process.env.CHROME_PATH || '/usr/bin/chromium';
  const port = CONFIG.port + 1000;
  const userDir = '/tmp/.fcloud-chrome-' + process.pid;
  // crashpad 要往 $HOME 写崩溃数据库；沙箱镜像里 HOME=/home/sandbox 属主是 sandbox(10001)，
  // 而 worker 以 --user node(1000) 执行 → HOME 不可写 → chrome_crashpad_handler 以
  // 「--database is required」退出 → chromium 完全起不来（issue #40 实测，线上同样会中）。
  // 所以把 HOME 指到一个临时可写目录，并把 crashpad 的数据库也显式放进去。
  const home = '/tmp/.fcloud-chrome-home-' + process.pid;
  await mkdir(home, { recursive: true });
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home };
  // detached:true → chromium 进自己的进程组，close 时能整组杀掉。
  // 实测：只 kill 主进程时 chromium 的 17 个子进程全部残留，连续验收几次就吃光 pids-limit。
  const child = spawn(bin, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--hide-scrollbars', '--mute-audio', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--disable-sync',
    // 渲染进程的 JS 堆封顶（2026-12-06）：默认上限在 512Mi 的 build 沙箱里偏高，
    // 页面本身很小（生成的静态站），给 192MiB 足够；顶不住会 OOM 掉渲染进程而不是把整个沙箱撑爆。
    // 注意这是**渲染进程**（页面 JS）的堆，不是浏览器主进程的。
    '--js-flags=--max-old-space-size=192',
    '--remote-debugging-port=' + port, '--user-data-dir=' + userDir, 'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c.toString(); });

  let version = null;
  const start = Date.now();
  while (Date.now() - start < 25000) {
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/json/version');
      if (res.ok) { version = await res.json(); break; }
    } catch { /* 还没起来 */ }
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!version) throw new Error('chromium 没能启动：' + stderr.slice(0, 300));

  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP 连接超时')), 15000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP 连接失败')); }, { once: true });
  });
  const cdp = new Cdp(ws);
  return {
    cdp,
    async close() {
      try { ws.close(); } catch { /* ignore */ }
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 组已不在 */ }
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      for (let i = 0; i < 20; i++) {
        if (child.exitCode !== null) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      try { await rm(userDir, { recursive: true, force: true }); } catch { /* ignore */ }
      try { await rm(home, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

/** 开一个新标签页并 attach，返回 { sid, close }。 */
async function newPage(cdp) {
  const target = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const attach = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  return {
    sid: attach.sessionId,
    targetId: target.targetId,
    async close() { await cdp.send('Target.closeTarget', { targetId: target.targetId }).catch(() => {}); },
  };
}

/**
 * 3.21 试玩：只对「像游戏」的页面生效（有 ≥ 300×200 的可见 canvas，且有文字是开始 / Start / Play 的按钮）。
 * 返回 { played, button }；不像游戏就 played:false，什么都不做。
 */
async function smokePlay(cdp, sid, consoleErrors) {
  // 有大画布：开始控件可以是 button / [role=button] / a / .btn；
  // 还没有画布（很多游戏点了开始才建 canvas）：只点真正的 <button>，不点链接，避免普通网站被点走。
  const probe = await cdp.send('Runtime.evaluate', {
    expression: "(() => { const hasCanvas = () => Array.from(document.querySelectorAll('canvas')).some((c) => { const r = c.getBoundingClientRect(); return r.width >= 300 && r.height >= 200; }); const big = hasCanvas(); const re = /^(开始|開始|start|play)/i; const sel = big ? 'button, [role=button], a, .btn' : 'button'; const el = Array.from(document.querySelectorAll(sel)).find((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 && re.test((b.textContent || '').trim()); }); if (!el) return null; const r = el.getBoundingClientRect(); return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2, text: (el.textContent || '').trim().slice(0, 20), big }); })()",
    returnByValue: true,
  }, sid).catch(() => null);
  const raw = probe && probe.result && probe.result.value;
  if (!raw) return { played: false };
  let target;
  try { target = JSON.parse(raw); } catch { return { played: false }; }
  const before = consoleErrors.length;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const click = async (x, y) => {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, sid).catch(() => {});
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, sid).catch(() => {});
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, sid).catch(() => {});
  };
  const KEYS = [
    ['ArrowUp', 'ArrowUp', 38], ['ArrowRight', 'ArrowRight', 39], ['ArrowDown', 'ArrowDown', 40], ['ArrowLeft', 'ArrowLeft', 37],
    ['w', 'KeyW', 87], ['d', 'KeyD', 68], ['s', 'KeyS', 83], ['a', 'KeyA', 65], [' ', 'Space', 32],
  ];
  await click(target.x, target.y);
  await sleep(500);
  if (!target.big) {
    const after = await cdp.send('Runtime.evaluate', {
      expression: "Array.from(document.querySelectorAll('canvas')).some((c) => { const r = c.getBoundingClientRect(); return r.width >= 300 && r.height >= 200; })",
      returnByValue: true,
    }, sid).catch(() => null);
    // 点了开始也没有画布：不是游戏，不继续按键（点击本身的报错照样记下）
    if (!(after && after.result && after.result.value === true)) {
      for (let i = before; i < consoleErrors.length; i++) {
        consoleErrors[i] = { ...consoleErrors[i], text: '（点「' + target.text + '」后）' + consoleErrors[i].text };
      }
      return { played: false, button: target.text, errors: consoleErrors.length - before };
    }
  }
  const size = await cdp.send('Runtime.evaluate', { expression: 'JSON.stringify([innerWidth, innerHeight])', returnByValue: true }, sid).catch(() => null);
  let w = 800, h = 600;
  try { [w, h] = JSON.parse(size.result.value); } catch { /* 用默认 */ }
  for (let i = 0; i < KEYS.length; i++) {
    const [key, code, vk] = KEYS[i];
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk }, sid).catch(() => {});
    await sleep(350);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk }, sid).catch(() => {});
    if (i % 3 === 2) await click(Math.round(w * (0.3 + 0.2 * (i % 2))), Math.round(h * 0.55));
  }
  await sleep(800);
  for (let i = before; i < consoleErrors.length; i++) {
    consoleErrors[i] = { ...consoleErrors[i], text: '（点「' + target.text + '」试玩后）' + consoleErrors[i].text };
  }
  return { played: true, button: target.text, errors: consoleErrors.length - before };
}

/** 一个视口：打开、收集、截图。 */
async function verifyViewport(browser, vp) {
  const { cdp } = browser;
  const page = await newPage(cdp);
  const consoleErrors = [];
  const failedRequests = [];
  const off = cdp.on((msg) => {
    if (msg.sessionId !== page.sid) return;
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      const args = (msg.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
      consoleErrors.push({ text: args, url: PAGE_URL });
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails || {};
      consoleErrors.push({ text: d.exception?.description || d.text || 'uncaught exception', url: PAGE_URL });
    } else if (msg.method === 'Network.responseReceived') {
      const r = msg.params.response || {};
      // favicon.ico 是浏览器自动请求的，页面没写就算正常，别当成失败资源报给用户
      if (typeof r.status === 'number' && r.status >= 400 && !/\\/favicon\\.ico(?:$|\\?)/.test(r.url || '')) {
        failedRequests.push({ url: r.url, status: r.status });
      }
    } else if (msg.method === 'Network.loadingFailed') {
      // 被取消的请求（ERR_ABORTED）不算失败：那是页面自己取消的
      if (msg.params.errorText !== 'net::ERR_ABORTED') {
        failedRequests.push({ url: 'request ' + msg.params.requestId, reason: msg.params.errorText });
      }
    }
  });

  try {
    await cdp.send('Page.enable', {}, page.sid);
    await cdp.send('Runtime.enable', {}, page.sid);
    await cdp.send('Network.enable', {}, page.sid);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: vp.width, height: vp.height, deviceScaleFactor: 1,
      // 注意：这里**必须** mobile:false（issue #40 实测）。
      // mobile:true 会让 Chromium 走移动端 viewport 语义——页面没有 <meta name="viewport"> 时
      // 会按 980px 虚拟宽度缩放，clientWidth 变成 980，scrollWidth 永远是 980，
      // 横向溢出恒为 0，手机端的溢出检查就完全失效了（实测 mobile=true 时 cw=980）。
      // 我们测的是「390px 宽度下布局会不会溢出」，要的是真 390 的 CSS 视口。
      mobile: false,
    }, page.sid);

    await cdp.send('Page.navigate', { url: PAGE_URL }, page.sid);
    // 等首屏渲染 + 脚本执行完：不依赖 load 事件（导航参数在扁平会话里不好拿）
    await new Promise((r) => setTimeout(r, 1500));

    const metrics = await cdp.send('Runtime.evaluate', {
      expression: 'JSON.stringify({sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth})',
      returnByValue: true,
    }, page.sid);
    let overflowPx = 0;
    try {
      const parsed = JSON.parse(metrics.result.value || '{}');
      overflowPx = Math.max(0, Number(parsed.sw || 0) - Number(parsed.cw || 0));
    } catch { /* ignore */ }

    // 3.10.2：截图前像真人一样往下滚一遍再回顶部，触发「滚动到才淡入」的内容。
    // 3.10.1 复测：9 个网站里 2 个被视觉检查判成「首屏以下全黑」，其实是淡入动效没触发，白返工一轮。
    try {
      await cdp.send('Runtime.evaluate', {
        // 3.10.3：必须先关掉 CSS 平滑滚动（scroll-behavior: smooth），否则 scrollTo(0,0) 要滚几百毫秒，
        // 截图时还停在半路，固定导航被截到页面中间（3.10.2 复测 9 个站里 6 个开了平滑滚动，出现多条误报）。
        expression: '(async () => { const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const de = document.documentElement; de.style.setProperty("scroll-behavior", "auto", "important"); if (document.body) document.body.style.setProperty("scroll-behavior", "auto", "important"); const go = (y) => scrollTo({ top: y, left: 0, behavior: "instant" }); const max = Math.min(de.scrollHeight, ' + CONFIG.shotMaxHeight + '); const step = Math.max(200, Math.floor(innerHeight * 0.8)); for (let y = 0; y < max; y += step) { go(y); await sleep(120); } go(max); await sleep(600); go(0); for (let i = 0; i < 20 && scrollY !== 0; i++) { await sleep(100); go(0); } await sleep(300); })()',
        awaitPromise: true,
      }, page.sid);
    } catch { /* 滚不动不影响验收 */ }

    const layout = await cdp.send('Page.getLayoutMetrics', {}, page.sid);
    const size = layout.cssContentSize || layout.contentSize || { width: vp.width, height: vp.height };
    // 截图降峰（2026-12-06）：原来是 captureBeyondViewport 整页 + scale 1，1440×8000 的 bitmap
    // 约 46MB，还要 PNG 编码缓冲，两遍视口叠加后把 build 沙箱（512Mi）顶到过正好 512Mi。
    // 验收判定（console / 失败请求 / 横向溢出 / 断链）**完全不看图**，图只是给人看的，
    // 所以这里只做两件事：高度封顶 SHOT_MAX_HEIGHT、按 SHOT_SCALE 缩放。
    // 尺寸变化不影响任何 check：overflow 用的是 scrollWidth - clientWidth（DOM 值，与截图无关）。
    const shotHeight = Math.ceil(Math.min(size.height, CONFIG.shotMaxHeight));
    const shot = await cdp.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: Math.ceil(size.width), height: shotHeight, scale: CONFIG.shotScale },
    }, page.sid);
    const screenshotPath = CONFIG.shotDir + '/' + vp.name + '.png';
    await writeFile(screenshotPath, Buffer.from(shot.data, 'base64'));

    // 3.21：试玩。页面上有大画布 + 「开始 / Start / Play」按钮（网页游戏）时，像真人一样点开始、
    // 按几秒方向键 / WASD / 空格、在画布中间点几下；这期间的报错照常记进 consoleErrors（带「试玩后」前缀）。
    // 以前只看静态首屏：实测一个射击游戏点「开始」后立刻崩溃（Cannot read properties of undefined），验收却通过了。
    const smoke = await smokePlay(cdp, page.sid, consoleErrors);

    return {
      name: vp.name, width: vp.width, height: vp.height,
      consoleErrors, failedRequests, overflowPx, screenshotPath, smoke,
    };
  } finally {
    off();
    await page.close();
  }
}

/** 站内链接：用页面里的 DOM 收集，再用 fetch 逐个验证。 */
async function checkLinks(browser) {
  const { cdp } = browser;
  const page = await newPage(cdp);
  try {
    await cdp.send('Page.enable', {}, page.sid);
    await cdp.send('Runtime.enable', {}, page.sid);
    await cdp.send('Page.navigate', { url: PAGE_URL }, page.sid);
    await new Promise((r) => setTimeout(r, 1500));
    const res = await cdp.send('Runtime.evaluate', {
      expression: "JSON.stringify(Array.from(document.querySelectorAll('a[href]')).map(a => a.href))",
      returnByValue: true,
    }, page.sid);
    let hrefs = [];
    try { hrefs = JSON.parse(res.result.value || '[]'); } catch { /* ignore */ }

    const origin = 'http://127.0.0.1:' + CONFIG.port;
    const sameOrigin = Array.from(new Set(hrefs.filter((u) => typeof u === 'string' && u.startsWith(origin))));
    const broken = [];
    for (const url of sameOrigin) {
      try {
        const r = await fetch(url, { redirect: 'follow' });
        if (r.status >= 400) broken.push({ url, status: r.status });
      } catch (e) {
        broken.push({ url, reason: String((e && e.message) || e).slice(0, 80) });
      }
    }
    return { checked: sameOrigin.length, broken };
  } finally {
    await page.close();
  }
}

async function main() {
  await mkdir(CONFIG.shotDir, { recursive: true });
  const server = await startStaticServer();
  let browser = null;
  try {
    browser = await launchChrome();
    const viewports = [];
    for (const vp of CONFIG.viewports) viewports.push(await verifyViewport(browser, vp));
    const links = CONFIG.checkLinks ? await checkLinks(browser) : null;
    console.log(CONFIG.resultPrefix + JSON.stringify({ viewports, links }));
  } finally {
    if (browser) await browser.close();
    server.close();
  }
}

main().catch((e) => {
  console.error('VERIFY_ERROR: ' + String((e && e.stack) || e).slice(0, 2000));
  process.exitCode = 1;
});
`;
}
