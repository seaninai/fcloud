#!/usr/bin/env node
// 压测用假 LLM（OpenAI 兼容 /chat/completions）。
//
// 为什么不用 worker 内置的 fake provider：那个只会写一张 index.html，覆盖不到
// docx（LibreOffice 转 PDF）和 video（render_video / Remotion）两种重活。
//
// 回放规则：任务 prompt 里带 `[stress:<type>:<index>]`，按类型与「最后一条 user 消息
// 之后有几个 assistant 回合」决定这一轮返回什么工具调用。等待时间用
// (index, turn) 做种子的对数正态分布 —— 三组用同一批任务时，每个任务的每轮延迟完全一致，
// 换一组不会因为随机数不同而改变负载。
//
// 只用 Node 内置模块；部署成 k8s Pod 时挂 ConfigMap 即可。
import { createServer } from 'node:http';

const PORT = num(process.env.FAKE_LLM_PORT, 8080);
/** 对数正态的均值（毫秒）：模拟真实模型首 token / 整轮耗时。 */
const DELAY_MEAN_MS = num(process.env.FAKE_LLM_DELAY_MEAN_MS, 2_000);
const DELAY_SIGMA = num(process.env.FAKE_LLM_DELAY_SIGMA, 0.6);
const DELAY_MIN_MS = num(process.env.FAKE_LLM_DELAY_MIN_MS, 300);
const DELAY_MAX_MS = num(process.env.FAKE_LLM_DELAY_MAX_MS, 8_000);
/** 视频任务的帧数：默认 450 = 720p/15s；本地正确性验证可用 180（6s）缩短渲染。 */
const VIDEO_FRAMES = Math.max(1, Math.floor(num(process.env.FAKE_VIDEO_FRAMES, 450)));

function num(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const SITE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>压测站点 · 山间咖啡</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, "Noto Sans CJK SC", sans-serif;
    background: #f7f5f0; color: #1f1c18; line-height: 1.65; }
  main { max-width: 980px; margin: 0 auto; padding: clamp(28px, 6vw, 72px) 20px; }
  h1 { font-size: clamp(30px, 6vw, 60px); line-height: 1.08; letter-spacing: -1px; margin: 0 0 18px; }
  .lede { color: #5c564c; font-size: clamp(16px, 2.2vw, 20px); margin: 0 0 36px; overflow-wrap: anywhere; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 18px; }
  .card { background: #fff; border: 1px solid #e4ded3; border-radius: 18px; padding: 22px; }
  .card h2 { font-size: 19px; margin: 0 0 8px; }
  .card p { margin: 0; color: #6e675c; overflow-wrap: anywhere; }
  .band { margin-top: 42px; padding: 26px; border-radius: 18px; background: #1f1c18; color: #f7f5f0; }
  .band p { margin: 0; overflow-wrap: anywhere; }
</style>
</head>
<body>
<main>
  <h1>从山间到杯中的一杯咖啡</h1>
  <p class="lede">压测用页面：单文件、相对资源、无外部依赖。内容只用于验证浏览器验收链路。</p>
  <div class="grid">
    <section class="card"><h2>当日烘焙</h2><p>小批量烘焙，记录豆温与出豆时间，风味以坚果和柑橘为主。</p></section>
    <section class="card"><h2>手冲参数</h2><p>水温 92 度，粉水比 1:15，分三段注水，总时长约两分半。</p></section>
    <section class="card"><h2>门店时段</h2><p>工作日八点到十八点，周末延长到二十点，支持自带杯。</p></section>
  </div>
  <div class="band"><p>这一段是压测页面的一部分：文字在窄屏上换行，不产生横向滚动。</p></div>
</main>
</body>
</html>
`;

const SLIDES_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>压测演示稿</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #101418; color: #f4f1ea;
    font-family: system-ui, -apple-system, "Noto Sans CJK SC", sans-serif; }
  section { min-height: 100vh; display: grid; place-content: center; gap: 16px;
    padding: clamp(28px, 7vw, 96px) clamp(20px, 6vw, 88px); border-bottom: 1px solid #263039; }
  h1, h2 { margin: 0; line-height: 1.1; letter-spacing: -1px; }
  h1 { font-size: clamp(34px, 7vw, 84px); }
  h2 { font-size: clamp(26px, 5vw, 56px); }
  p { margin: 0; max-width: 62ch; color: #aab6c0; font-size: clamp(16px, 2.2vw, 24px); overflow-wrap: anywhere; }
  .tag { color: #f0b35a; font-size: 14px; letter-spacing: 3px; text-transform: uppercase; }
</style>
</head>
<body>
  <section><span class="tag">01 / 开场</span><h1>一杯咖啡的旅程</h1><p>压测用演示稿，验证 slides 类型的站点验收链路。</p></section>
  <section><span class="tag">02 / 产地</span><h2>海拔与处理法</h2><p>高海拔慢熟豆更紧实，水洗处理带来干净的酸质与清晰的甜感。</p></section>
  <section><span class="tag">03 / 冲煮</span><h2>把参数写进日常</h2><p>固定粉水比与水温，每次只改一个变量，才能知道风味变化来自哪里。</p></section>
</body>
</html>
`;

const SLIDES_SPEC = {
  title: '一杯咖啡的旅程',
  subtitle: '压测演示稿',
  slides: [
    { title: '一杯咖啡的旅程', subtitle: '压测演示稿' },
    { title: '产地', bullets: ['高海拔慢熟豆更紧实', '水洗处理带来干净酸质'] },
    { title: '冲煮', bullets: ['固定粉水比与水温', '每次只改一个变量'], table: { headers: ['参数', '值'], rows: [['粉水比', '1:15'], ['水温', '92°C']] } },
  ],
};

const DOCX_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>压测周报</title></head>
<body>
  <h1>压测周报</h1>
  <p>本文档由压测假模型生成，用于验证 docx 任务的 LibreOffice 转换与验收链路。</p>
  <p>本周完成了队列消费者重连、重活令牌框架和视频渲染工具收口三项工作。</p>
  <table border="1">
    <tr><th>项目</th><th>状态</th></tr>
    <tr><td>消费者重连</td><td>已完成</td></tr>
    <tr><td>重活令牌</td><td>验证中</td></tr>
  </table>
</body>
</html>
`;

const videoSetup = () =>
  'mkdir -p /workspace/video /workspace/dist ' +
  '&& cp -r /opt/remotion/starters/explainer/. /workspace/video/ ' +
  '&& ln -sfn /opt/remotion/node_modules /workspace/video/node_modules ' +
  `&& sed -i 's/durationInFrames={180}/durationInFrames={${VIDEO_FRAMES}}/' /workspace/video/src/Root.tsx ` +
  '&& ls /workspace/video/src';

const DOCX_CONVERT =
  'mkdir -p /workspace/src /workspace/dist ' +
  '&& soffice --headless --norestore -env:UserInstallation=file:///tmp/lo-stress ' +
  "--convert-to 'docx:MS Word 2007 XML' --outdir /workspace/dist /workspace/src/report.html " +
  '&& ls -l /workspace/dist';

/** 读最后一条 user 消息里的任务标记。 */
function taskMarker(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== 'user') continue;
    const text = String(message.content ?? '');
    const match = text.match(/\[stress:([a-z]+):(\d+)\]/);
    return match ? { type: match[1], index: Number(match[2]) } : { type: 'site', index: 0 };
  }
  return { type: 'site', index: 0 };
}

/** 最后一条 user 消息之后已经有几个 assistant 回合（0 = 第一轮）。 */
function turnIndex(messages) {
  let turn = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === 'user') break;
    if (message.role === 'assistant') turn += 1;
  }
  return turn;
}

/** 种子化 PRNG：同一个 (index, turn) 永远得到同一个延迟。 */
function seeded(index, turn) {
  let seed = (0x9e3779b9 ^ Math.imul(index + 1, 2654435761) ^ Math.imul(turn + 1, 40503)) | 0;
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 对数正态等待（均值 = DELAY_MEAN_MS），裁剪到 [min, max]。 */
function delayFor(index, turn) {
  const rand = seeded(index, turn);
  const u1 = Math.max(1e-9, rand());
  const u2 = rand();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const mu = Math.log(DELAY_MEAN_MS) - (DELAY_SIGMA * DELAY_SIGMA) / 2;
  return Math.min(DELAY_MAX_MS, Math.max(DELAY_MIN_MS, Math.round(Math.exp(mu + DELAY_SIGMA * z))));
}

/** 这一轮的剧本：工具调用或纯文本收尾。 */
function plan(type, turn, allowTools) {
  if (!allowTools) {
    return { kind: 'text', text: '已完成：任务产物已经写入 /workspace/dist，等待自动验收。' };
  }
  if (type === 'video') {
    if (turn === 0) return { kind: 'tool', name: 'exec', args: { cmd: videoSetup(), timeout_ms: 120_000 } };
    if (turn === 1) {
      return {
        kind: 'tool',
        name: 'render_video',
        args: { composition: 'Main', output: '/workspace/dist/video.mp4' },
      };
    }
    return { kind: 'text', text: '视频已渲染到 /workspace/dist/video.mp4（720p / 15 秒）。' };
  }
  if (type === 'docx') {
    if (turn === 0) {
      return { kind: 'tool', name: 'write_file', args: { path: '/workspace/src/report.html', content: DOCX_HTML } };
    }
    if (turn === 1) return { kind: 'tool', name: 'exec', args: { cmd: DOCX_CONVERT, timeout_ms: 120_000 } };
    return { kind: 'text', text: 'Word 文档已生成到 /workspace/dist/report.docx。' };
  }
  if (type === 'slides') {
    if (turn === 0) {
      return { kind: 'tool', name: 'write_file', args: { path: '/workspace/deck.json', content: JSON.stringify(SLIDES_SPEC, null, 2) } };
    }
    if (turn === 1) {
      return {
        kind: 'tool',
        name: 'exec',
        args: { cmd: 'node /opt/pptx/build.mjs /workspace/deck.json "/workspace/dist/压测演示.pptx"', timeout_ms: 120_000 },
      };
    }
    return { kind: 'text', text: '已完成 slides 任务，产物在 /workspace/dist/压测演示.pptx。' };
  }
  // site
  if (turn === 0) {
    return { kind: 'tool', name: 'write_file', args: { path: '/workspace/dist/index.html', content: SITE_HTML } };
  }
  return { kind: 'text', text: `已完成 ${type} 任务，产物在 /workspace/dist/index.html。` };
}

function sse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

let callSeq = 0;

function sendTool(res, call) {
  callSeq += 1;
  sse(res, { choices: [{ delta: { role: 'assistant', content: '' }, finish_reason: null }] });
  sse(res, {
    choices: [{
      delta: {
        tool_calls: [{
          index: 0,
          id: `call_stress_${callSeq}`,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        }],
      },
      finish_reason: null,
    }],
  });
  sse(res, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
  sse(res, {
    choices: [],
    usage: { prompt_tokens: 120, completion_tokens: 24, prompt_tokens_details: { cached_tokens: 0 } },
  });
  res.end('data: [DONE]\n\n');
}

function sendText(res, text) {
  sse(res, { choices: [{ delta: { role: 'assistant', content: text }, finish_reason: null }] });
  sse(res, { choices: [{ delta: {}, finish_reason: 'stop' }] });
  sse(res, {
    choices: [],
    usage: { prompt_tokens: 120, completion_tokens: 24, prompt_tokens_details: { cached_tokens: 0 } },
  });
  res.end('data: [DONE]\n\n');
}

function sleepUnlessClosed(ms, req) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    req.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

const stats = { requests: 0, toolCalls: 0, textReplies: 0, delayMsSum: 0, byType: {} };

const server = createServer(async (req, res) => {
  if (req.method === 'GET' && (req.url === '/healthz' || req.url === '/')) {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (req.method === 'GET' && req.url === '/stats') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(stats));
    return;
  }
  if (req.method !== 'POST' || !String(req.url ?? '').endsWith('/chat/completions')) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
    return;
  }

  let raw = '';
  try {
    for await (const chunk of req) raw += chunk;
  } catch {
    res.destroy();
    return;
  }

  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'invalid json' } }));
    return;
  }

  const messages = Array.isArray(body.messages) ? body.messages : [];
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const marker = taskMarker(messages);
  const turn = turnIndex(messages);
  const delayMs = delayFor(marker.index, turn);
  const script = plan(marker.type, turn, tools.length > 0);

  stats.requests += 1;
  stats.delayMsSum += delayMs;
  stats.byType[marker.type] = (stats.byType[marker.type] ?? 0) + 1;
  console.log(
    `[fake-llm] task=${marker.index} type=${marker.type} turn=${turn} ` +
    `delay_ms=${delayMs} reply=${script.kind === 'tool' ? script.name : 'text'} tools=${tools.length}`,
  );

  await sleepUnlessClosed(delayMs, req);
  if (res.destroyed) return;

  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });

  if (script.kind === 'tool') {
    stats.toolCalls += 1;
    sendTool(res, script);
  } else {
    stats.textReplies += 1;
    sendText(res, script.text);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(
    `[fake-llm] listening on :${PORT} mean=${DELAY_MEAN_MS}ms sigma=${DELAY_SIGMA} ` +
    `range=${DELAY_MIN_MS}-${DELAY_MAX_MS}ms`,
  );
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_000).unref();
  });
}
