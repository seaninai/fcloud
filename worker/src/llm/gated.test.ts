import { describe, expect, it } from 'vitest';
import { createNoopLlmGate, type LlmGate } from '@fcloud/shared';
import { gateLlmClient } from './gated.js';
import type { LLMClient, LLMResult } from './types.js';

const result = { content: 'ok' } as unknown as LLMResult;
const client: LLMClient = { complete: async () => result };

describe('gateLlmClient', () => {
  it('闸门关闭 → 原样返回原 client', () => {
    expect(gateLlmClient(client, createNoopLlmGate())).toBe(client);
  });

  it('闸门打开 → 走 task 泳道，透传 signal / onQueueWait / tag', async () => {
    const seen: Array<{ lane: string; tag?: string; hasWait: boolean; hasSignal: boolean }> = [];
    const gate: LlmGate = {
      enabled: true,
      async run(lane, fn, opts) {
        seen.push({ lane, tag: opts?.tag, hasWait: typeof opts?.onQueueWait === 'function', hasSignal: !!opts?.signal });
        return fn();
      },
      async inflight() { return 0; },
    };
    const gated = gateLlmClient(client, gate);
    const ac = new AbortController();
    expect(await gated.complete({ messages: [], signal: ac.signal, onQueueWait: () => {}, tag: 't1' })).toBe(result);
    expect(seen).toEqual([{ lane: 'task', tag: 't1', hasWait: true, hasSignal: true }]);
  });
});
