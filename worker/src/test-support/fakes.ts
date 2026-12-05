// 假 LLM（录制好的回复）与内存沙箱：给 agent / 工具 / llm 的单测用，不碰网络和 Docker。
// 思路照搬 FinalCheck scripts/sim + tests/agent-service.test.mjs：
//   ① 有序回复队列（按调用顺序取），断言看「请求了几次、带没带 tool 回填」；
//   ② 流式按 SSE 拟真（tool_calls 拆成两个 chunk，才测得出拼接 bug）。
import type { Sandbox, ExecResult } from '@fcloud/shared';
import type { ChatMessage, LLMClient, LLMRequest, LLMResult, TokenUsage, ToolCall } from '../llm/types.js';
import type { CapacityWaitConfig } from '../queue/capacity.js';

/**
 * 测试用的容量等待配置（issue #109）。
 *
 * 默认**不允许等待**：sleep 直接抛错。
 * 为什么不是「立即返回」：容量等待是 `for(;;) { await sleep() }` 的微任务循环，
 * sleep 立即 resolve 会让循环永不让出事件循环 —— vitest 的超时定时器根本没机会触发，
 * 表现是整个进程吃满 4G 内存后 OOM（实测踩过：#110 的 profile 用例用 capacity:true
 * 让 create 抛错，正好落进这个坑）。
 * 需要等待语义的用例自己传一份带可控 sleep 的配置（见 lifecycle.capacity.test.ts）。
 */
export const TEST_CAPACITY: CapacityWaitConfig = {
  baseDelayMs: 1,
  maxDelayMs: 1,
  maxWaitMs: 60 * 60_000,
  sleep: async () => {
    throw new Error(
      '测试走到了沙箱容量等待：请显式传 capacity（maxWaitMs: 0 表示不等待，' +
        '或者像 lifecycle.capacity.test.ts 那样注入可控的 sleep）',
    );
  },
  now: () => Date.now(),
};

export interface ScriptedReply {
  content?: string;
  /** 思考模型的推理文本（经 onReasoning 流出）。 */
  reasoning?: string;
  toolCalls?: Array<{ id?: string; name: string; args: Record<string, unknown>; /** 直接给原始参数串（测非法 JSON）。 */ rawArguments?: string }>;
  usage?: Partial<TokenUsage>;
  /** 抛错代替返回（测错误路径）。 */
  error?: string;
}

/** 记录每次请求，便于断言。 */
export interface RecordedRequest {
  messages: ChatMessage[];
  toolNames: string[];
}

export function createFakeLLM(replies: ScriptedReply[]): LLMClient & { requests: RecordedRequest[] } {
  const queue = [...replies];
  const requests: RecordedRequest[] = [];
  return {
    requests,
    async complete(req: LLMRequest): Promise<LLMResult> {
      requests.push({
        messages: req.messages.map((m) => ({ ...m })),
        toolNames: (req.tools ?? []).map((t) => t.function.name),
      });
      const reply = queue.shift();
      if (!reply) throw new Error('假 LLM 回复队列已空（测试脚本不够用）');
      if (reply.error) throw new Error(reply.error);
      const toolCalls: ToolCall[] = (reply.toolCalls ?? []).map((tc, i) => ({
        id: tc.id ?? `call_${i + 1}`,
        type: 'function' as const,
        function: { name: tc.name, arguments: tc.rawArguments ?? JSON.stringify(tc.args) },
      }));
      if (reply.reasoning) for (const chunk of chunkText(reply.reasoning)) req.onReasoning?.(chunk);
      for (const call of toolCalls) req.onToolCallStart?.(call.function.name);
      const content = reply.content ?? '';
      for (const chunk of chunkText(content)) req.onDelta?.(chunk);
      return {
        content,
        toolCalls,
        usage: { promptTokens: reply.usage?.promptTokens ?? 10, completionTokens: reply.usage?.completionTokens ?? 5 },
        finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      };
    },
  };
}

function chunkText(text: string): string[] {
  if (text === '') return [];
  const half = Math.ceil(text.length / 2);
  return [text.slice(0, half), text.slice(half)].filter(Boolean);
}

/**
 * 把若干条 SSE data 行拼成 Response（测 llm 客户端用）。
 * tool_calls 拆成两个 chunk（先 name 后 arguments）——与真实网关一致。
 */
export function sseResponse(chunks: Array<Record<string, unknown>>, opts: { status?: number } = {}): Response {
  const body = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
  return new Response(body, {
    status: opts.status ?? 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

/** 内存沙箱：用一个 Map 假装 /workspace，exec 只支持测试用到的那几条。 */
export function createFakeSandbox(initial: Record<string, string> = {}): Sandbox & {
  files: Map<string, string>;
  execCalls: string[];
} {
  const files = new Map<string, string>(Object.entries(initial));
  const execCalls: string[] = [];
  const strip = (p: string): string => p.replace(/^\/workspace\/?/, '');
  return {
    id: 'fake-sandbox',
    files,
    execCalls,
    async exec(cmd: string): Promise<ExecResult> {
      execCalls.push(cmd);
      // readTextFile 的存在性探针
      const probe = cmd.match(/if \[ -d '([^']+)' \]; then echo DIR; elif \[ ! -e '([^']+)' \]; then echo MISSING; else wc -c < '([^']+)'; fi/);
      if (probe) {
        const [, a, b, c] = probe;
        const rel = strip(a ?? b ?? c ?? '');
        if (!files.has(rel)) return { exitCode: 0, stdout: 'MISSING\n', stderr: '', durationMs: 0 };
        return { exitCode: 0, stdout: `${(files.get(rel) ?? '').length}\n`, stderr: '', durationMs: 0 };
      }
      // find . -type f（listArtifactFiles）
      if (cmd.includes('find . -type f')) {
        const prefix = (cmd.match(/cd '([^']+)'/) ?? [])[1] ?? '';
        const dir = strip(prefix).replace(/\/$/, '');
        const list = [...files.keys()].filter((k) => (dir === '' ? true : k.startsWith(`${dir}/`)));
        return { exitCode: 0, stdout: `${list.sort().join('\n')}\n`, stderr: '', durationMs: 0 };
      }
      return { exitCode: 0, stdout: '', stderr: '', durationMs: 0 };
    },
    async writeFile(path: string, data: string | Uint8Array): Promise<void> {
      files.set(strip(path), typeof data === 'string' ? data : new TextDecoder().decode(data));
    },
    async readFile(path: string): Promise<Uint8Array> {
      const rel = strip(path);
      if (!files.has(rel)) throw new Error(`读取沙箱文件失败（${path}）`);
      return new TextEncoder().encode(files.get(rel) ?? '');
    },
    async putArchive(): Promise<void> {
      throw new Error('fake sandbox 不支持 putArchive');
    },
    async getArchive(): Promise<Uint8Array> {
      throw new Error('fake sandbox 不支持 getArchive');
    },
    async destroy(): Promise<void> {
      /* 无操作 */
    },
  };
}
