import { contentText } from './types.js';
// 脚本化假模型（issue #41）：只在端到端测试里替代真实 LLM，保证 CI 稳定、不花 token。
//
// 为什么是脚本而不是「录制回放」：
//   e2e 要断言的是一条完整链路——用户消息立即出现 → SSE 步骤行 → 成果卡 → 预览 → 第二轮 → 停止。
//   这要求模型行为**确定**：第几轮调哪个工具、写什么文件、什么时候收尾，全部可预测。
//   录制回放依赖真实模型的随机性，回放时又容易和请求体（历史消息）对不上。
//
// 行为（按「最后一条 user 消息之后已有几个 assistant 回合」判断第几轮）：
//   快速任务：write_file dist/index.html → exec ls dist → 纯文本收尾
//   慢速任务（prompt 含 slow / 慢）：每轮 exec sleep 1，直到用户取消或撞到轮数上限
//   收尾请求（不带 tools）：直接返回一段总结文字
//
// 安全边界（issue #41 要求「只在测试环境生效」）：本模块自身不知道环境，
// 由 config.ts 的 resolveLlmProvider 把关——只有 NODE_ENV=test 且 LLM_PROVIDER=fake 时
// main.ts 才会构造它；生产环境里 LLM_PROVIDER=fake 会让 worker 启动失败。
import type { ChatMessage, LLMClient, LLMRequest, LLMResult } from './types.js';
import { FAKE_MODEL } from './provider.js';

/** 每轮的人工延迟：让「运行中」状态在浏览器里可观测（e2e 要断言步骤行、停止按钮）。 */
const DEFAULT_TURN_DELAY_MS = 250;

/** 慢速任务的标记：prompt 里出现这些词就走「每轮 sleep」的分支。 */
const SLOW_MARKER = /\bslow\b|慢速|慢任务/i;

const ARTIFACT_HTML = [
  '<!doctype html>',
  '<html lang="zh-CN">',
  '<head>',
  '  <meta charset="utf-8" />',
  '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
  '  <title>fcloud e2e 验收页面</title>',
  '  <style>',
  '    body { margin: 0; min-height: 100vh; display: grid; place-items: center;',
  '      background: #f7f5f0; color: #1f1c18; font-family: system-ui, sans-serif; }',
  '    main { text-align: center; }',
  '    h1 { font-size: 28px; margin: 0 0 8px; }',
  '    p { color: #6e675c; margin: 0; }',
  '  </style>',
  '</head>',
  '<body>',
  '  <main>',
  '    <h1>fcloud e2e 验收页面</h1>',
  '    <p>这张页面由脚本化假模型生成，只用于端到端测试。</p>',
  '  </main>',
  '</body>',
  '</html>',
  '',
].join('\n');

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

/** 可被 AbortSignal 打断的 sleep（取消任务时要立刻停下，不能等满延迟）。 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(abortError());
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 最后一条 user 消息的正文（收尾请求里的说明也算 user，所以只看真正的内容轮）。 */
function lastUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === 'user') return contentText(message.content);
  }
  return '';
}

/**
 * 本轮是第几个 assistant 回合（从 0 开始）。
 * 只看「最后一条 user 消息之后」的 assistant 消息，历史轮次的 assistant（task_result）不计。
 */
function turnIndex(messages: ChatMessage[]): number {
  let turn = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === 'user') break;
    if (message.role === 'assistant') turn += 1;
  }
  return turn;
}

/** 假模型给 slides 任务用的最小 deck spec（3 页，含表格/图表各一页）。 */
const FAKE_DECK = {
  title: 'fcloud e2e 演示文稿',
  slides: [
    { title: 'fcloud e2e 演示文稿', subtitle: '脚本化假模型生成' },
    { title: '核心数据', bullets: ['数据一：42', '数据二：+18%'], table: { headers: ['指标', '数值'], rows: [['数据一', '42'], ['数据二', '+18%']] } },
    { title: '趋势', bullets: ['连续增长'], chart: { type: 'bar', categories: ['Q1', 'Q2', 'Q3'], series: [{ name: '增长', values: [10, 14, 18] }] } },
  ],
};

function textResult(content: string): LLMResult {
  return {
    content,
    toolCalls: [],
    usage: { promptTokens: 120, completionTokens: 24, cachedTokens: 0 },
    finishReason: 'stop',
  };
}

function toolResult(name: string, args: Record<string, unknown>): LLMResult {
  return {
    content: '',
    toolCalls: [{ id: `call_${name}_${Date.now()}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    usage: { promptTokens: 120, completionTokens: 24, cachedTokens: 0 },
    finishReason: 'tool_calls',
  };
}

export interface FakeLLMOptions {
  /** 每轮延迟毫秒数，默认 250；e2e 可用 FAKE_LLM_DELAY_MS 覆盖。 */
  turnDelayMs?: number;
}

/**
 * 创建假模型客户端。
 * 随机性为零：同一段消息历史永远得到同一组回复，所以 e2e 的每一步都可靠。
 */
export function createFakeLLM(options: FakeLLMOptions = {}): LLMClient {
  const turnDelayMs = options.turnDelayMs ?? DEFAULT_TURN_DELAY_MS;

  return {
    async complete(req: LLMRequest): Promise<LLMResult> {
      if (req.signal?.aborted) throw abortError();
      await sleep(turnDelayMs, req.signal);

      const system = req.messages.find((message) => message.role === 'system')?.content ?? '';
      const slidesTask = system.includes('/opt/pptx/build.mjs') || system.includes('演示文稿 agent');

      // 3.10.0 视觉验收请求：假模型一律判「没有严重问题」
      if (system.includes('视觉验收员')) return textResult('{"blocking": [], "minor": []}');

      // 收尾轮（loop.ts 收尾请求不带 tools）：只输出结论。
      if (!req.tools || req.tools.length === 0) {
        return textResult(
          slidesTask
            ? '已完成：在 /workspace/dist 下生成了真实的 .pptx，并已通过验收。'
            : '已完成：在 /workspace/dist 下生成了 index.html（单文件、相对路径、无后端依赖）。打开 index.html 即可预览。',
        );
      }

      const prompt = lastUserText(req.messages);
      const turn = turnIndex(req.messages);

      if (SLOW_MARKER.test(prompt)) {
        // 慢任务：每轮睡 1 秒。用户点「停止」后，worker 在下一轮 / 下一个工具调用前就能看到取消标记。
        return toolResult('exec', { cmd: 'sleep 1', timeout_ms: 10_000 });
      }

      if (slidesTask) {
        if (turn === 0) {
          return toolResult('write_file', { path: '/workspace/deck.json', content: JSON.stringify(FAKE_DECK, null, 2) });
        }
        if (turn === 1) {
          return toolResult('exec', {
            cmd: 'node /opt/pptx/build.mjs /workspace/deck.json "/workspace/dist/fcloud e2e 演示.pptx"',
            timeout_ms: 60_000,
          });
        }
        if (turn === 2) {
          return toolResult('exec', { cmd: 'ls -la dist', timeout_ms: 10_000 });
        }
        return textResult('已生成 3 页 PowerPoint：dist/fcloud e2e 演示.pptx（含表格与图表）。');
      }

      if (turn === 0) {
        return toolResult('write_file', { path: '/workspace/dist/index.html', content: ARTIFACT_HTML });
      }
      if (turn === 1) {
        return toolResult('exec', { cmd: 'ls -la dist', timeout_ms: 10_000 });
      }
      return textResult(
        '已生成一个单文件页面：dist/index.html。页面含标题「fcloud e2e 验收页面」，样式内联，资源全部相对路径。',
      );
    },
  };
}

export { ARTIFACT_HTML, FAKE_MODEL };
