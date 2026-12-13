// 给 LLMClient 套上「模型调用排队」（3.5.0，见 packages/shared/src/llm-gate.ts）。
// worker 里所有模型调用都走 task 泳道；对话（api）走 interactive，能用预留名额。
import type { LlmGate } from '@fcloud/shared';
import type { LLMClient } from './types.js';

export function gateLlmClient(client: LLMClient, gate: LlmGate): LLMClient {
  if (!gate.enabled) return client;
  return {
    complete(req) {
      return gate.run('task', () => client.complete(req), {
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.onQueueWait ? { onQueueWait: req.onQueueWait } : {}),
        ...(req.tag ? { tag: req.tag } : {}),
      });
    },
  };
}
