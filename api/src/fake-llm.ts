// 测试用的假 LLM 网关（issue #43）：起一个本地 SSE 服务，按脚本回复。
// 不碰真网关、不烧 token，让 api 的对话回合走完整的 HTTP + 流式路径。
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChatContentPart } from './chat-llm.js';

export interface FakeReply {
  /** 流式文本增量。 */
  deltas?: string[];
  /** 推理增量（issue #51）：先发这些 thought 片段，再发 deltas。 */
  thought?: string;
  /** 是否调用 build（参数对象）。 */
  build?: { type: string; brief: string };
  /**
   * 其它工具调用（issue #82：remember / forget / search_past_chats）。
   * 每个都像真实网关那样把 name 和 arguments 分两段发、各自带独立 id。
   */
  tools?: Array<{ name: string; args: Record<string, unknown> }>;
  usage?: { promptTokens: number; completionTokens: number };
  /** 返回非 2xx（测错误路径）。 */
  status?: number;
  /** 延迟多少毫秒才开始回包（测「回合仍在跑」的中间状态；默认立即）。 */
  delayMs?: number;
}

export interface FakeLlm {
  baseUrl: string;
  /** 记录每次收到的请求体（测「历史有没有带上」「注入了什么」「给了哪些工具」）。 */
  requests: Array<{
    // 2026-12 视觉输入：带图消息的 content 是 [{type:'text'},{type:'image_url'}]，
    // 没有图仍是字符串；测试断言文字时用 chatMessageText() 归一化。
    messages: Array<{ role: string; content: string | ChatContentPart[] }>;
    tools?: Array<{ type?: string; function?: { name?: string } }>;
  }>;
  close(): Promise<void>;
}

/** 起一个假的 chat/completions 服务；replyFor(n) 决定第 n 次请求回什么。 */
export async function startFakeLlm(replyFor: (n: number) => FakeReply): Promise<FakeLlm> {
  const requests: FakeLlm['requests'] = [];
  let calls = 0;
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
      res.statusCode = 404;
      res.end();
      return;
    }
    let body = '';
    req.on('data', (c: Buffer) => {
      body += c.toString();
    });
    req.on('end', async () => {
      try {
        requests.push(JSON.parse(body) as FakeLlm['requests'][number]);
      } catch {
        /* 忽略 */
      }
      const reply = replyFor(calls);
      calls += 1;

      // delayMs：测试可以制造「回合还在跑」的确定窗口（刷新续接的 activeTurnId）
      if (reply.delayMs && reply.delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
      }

      if (reply.status && reply.status !== 200) {
        res.statusCode = reply.status;
        res.setHeader('content-type', 'application/json');
        res.end('{"error":"fake failure"}');
        return;
      }

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      // 推理先于正文（issue #51）：真实思考模型也是先 reasoning 再 content
      if (reply.thought) {
        for (const t of [reply.thought.slice(0, Math.ceil(reply.thought.length / 2)), reply.thought.slice(Math.ceil(reply.thought.length / 2))]) {
          if (t !== '') res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: t } }] })}\n\n`);
        }
      }
      for (const d of reply.deltas ?? []) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: d } }] })}\n\n`);
      }
      if (reply.build) {
        // 真实网关会把 name 和 arguments 分两段发
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'build' } }] } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { arguments: JSON.stringify(reply.build) } }] } }],
          })}\n\n`,
        );
      }
      // issue #82：其它工具调用（每个独立 id，name 与 arguments 分两段发）
      let toolIndex = 0;
      for (const call of reply.tools ?? []) {
        const id = `call_${toolIndex + 2}`;
        toolIndex += 1;
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: toolIndex - 1, id, function: { name: call.name } }] } }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: toolIndex - 1, id, function: { arguments: JSON.stringify(call.args) } }] } }],
          })}\n\n`,
        );
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: { prompt_tokens: reply.usage?.promptTokens ?? 10, completion_tokens: reply.usage?.completionTokens ?? 5 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
