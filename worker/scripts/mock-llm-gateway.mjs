// 本地假网关：模拟 OpenAI 兼容 /chat/completions 的流式响应，用来在没有真实 key 的情况下
// 跑通 run-once 的完整链路（真 HTTP + 真 SSE 解析 + 真 Docker 沙箱 + 真工具执行）。
//
//   node worker/scripts/mock-llm-gateway.mjs            # 默认 127.0.0.1:8799
//   MOCK_PORT=9000 node worker/scripts/mock-llm-gateway.mjs
//
// 它按脚本推进：第 1 次请求 → 写 index.html；第 2 次 → 写 style.css；第 3 次 → 写 app.js；
// 第 4 次 → 跑 ls 自检；第 5 次 → 输出总结。请求里带了 tools 就回 tool_calls，
// 没带 tools（收尾轮）就只回正文。
import { createServer } from 'node:http';

const port = Number(process.env.MOCK_PORT ?? 8799);
const HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>番茄钟</title><link rel="stylesheet" href="./style.css"></head>
<body>
<main class="app">
  <h1>番茄钟</h1>
  <div class="clock" id="clock">25:00</div>
  <button id="start">开始</button><button id="reset">重置</button>
</main>
<script src="./app.js"></script>
</body></html>`;

const CSS = `:root{color-scheme:dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#18181b;color:#f4f4f5;font-family:system-ui,sans-serif}
.app{text-align:center}
.clock{font-size:72px;font-variant-numeric:tabular-nums;margin:16px 0}
button{margin:0 6px;padding:10px 22px;border-radius:10px;border:1px solid #3f3f46;background:#27272a;color:inherit;font-size:16px;cursor:pointer}`;

const JS = `const clock = document.getElementById('clock');
let left = 25 * 60, timer = null;
const paint = () => { clock.textContent = String(Math.floor(left / 60)).padStart(2, '0') + ':' + String(left % 60).padStart(2, '0'); };
document.getElementById('start').onclick = () => {
  if (timer) return;
  timer = setInterval(() => { if (left > 0) { left -= 1; paint(); } else { clearInterval(timer); timer = null; } }, 1000);
};
document.getElementById('reset').onclick = () => { clearInterval(timer); timer = null; left = 25 * 60; paint(); };
paint();`;

const steps = [
  { tool: 'write_file', args: { path: '/workspace/dist/index.html', content: HTML } },
  { tool: 'write_file', args: { path: '/workspace/dist/style.css', content: CSS } },
  { tool: 'write_file', args: { path: '/workspace/dist/app.js', content: JS } },
  { tool: 'exec', args: { cmd: 'ls -la dist; grep -o "href=\\"./style.css\\"" dist/index.html' } },
  { content: '做好了番茄钟：dist/index.html、dist/style.css、dist/app.js，资源都是相对路径，直接打开 index.html 即可。' },
];

const sseChunk = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

function reply(body) {
  const turn = body.messages.filter((m) => m.role === 'assistant').length;
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  const step = hasTools ? steps[Math.min(turn, steps.length - 1)] : steps[steps.length - 1];
  if (!step) return [{ choices: [{ delta: { content: '没有更多步骤' }, finish_reason: 'stop' }] }];

  if (step.tool) {
    // tool_calls 按真实网关的节奏拆成两个 chunk：先 name，再 arguments
    return [
      { choices: [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call_${turn + 1}`, type: 'function', function: { name: step.tool, arguments: '' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify(step.args) } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 900 + turn * 120, completion_tokens: 180 + turn * 40 } },
    ];
  }
  return [
    { choices: [{ delta: { content: step.content.slice(0, 40) } }] },
    { choices: [{ delta: { content: step.content.slice(40) }, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 900 + turn * 120, completion_tokens: 60 } },
  ];
}

const server = createServer((req, res) => {
  if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
    return;
  }
  let raw = '';
  req.on('data', (c) => {
    raw += c;
  });
  req.on('end', () => {
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {
      res.writeHead(400).end('{"error":"bad json"}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    for (const chunk of reply(body)) res.write(sseChunk(chunk));
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`mock LLM gateway on http://127.0.0.1:${port}/v1`);
});
