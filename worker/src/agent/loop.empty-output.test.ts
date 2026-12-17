// 3.16：模型把输出额度全花在思考上（finish_reason=length、没有正文也没有工具调用）时，
// 就地追加提醒接着做，而不是抛错让整条任务重跑。
import { describe, expect, it } from 'vitest';
import { EMPTY_OUTPUT_INSTRUCTION, EMPTY_OUTPUT_MAX_NUDGES, runAgent } from './loop.js';
import { createFakeSandbox } from '../test-support/fakes.js';
import { LLMEmptyResponseError, contentText, type LLMClient, type LLMRequest, type LLMResult } from '../llm/types.js';

const empty = () => new LLMEmptyResponseError('模型输出达到上限（推理用光了输出 token，没有正文也没有工具调用）', {
  usage: { promptTokens: 100, completionTokens: 32768 }, finishReason: 'length',
});
const write: LLMResult = {
  content: '', finishReason: 'tool_calls', usage: { promptTokens: 1, completionTokens: 1 },
  toolCalls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'dist/index.html', content: '<h1>ok</h1>' }) } }],
};
const done: LLMResult = { content: '做好了', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1 } };

function scripted(steps: Array<Error | LLMResult>, seen: LLMRequest[]): LLMClient {
  let i = 0;
  return {
    async complete(req) {
      seen.push({ ...req, messages: [...req.messages] });
      const step = steps[Math.min(i++, steps.length - 1)]!;
      if (step instanceof Error) throw step;
      return step;
    },
  };
}

describe('runAgent：思考吃光输出额度', () => {
  it('追加提醒后接着做，任务正常完成；这次花掉的 token 也记账', async () => {
    const seen: LLMRequest[] = [];
    const result = await runAgent({ taskId: 'e1', taskType: 'site', prompt: '做个格斗游戏', sandbox: createFakeSandbox(), llm: scripted([empty(), write, done], seen) });
    expect(result.files).toEqual(['dist/index.html']);
    const nudge = seen[1]!.messages[seen[1]!.messages.length - 1]!;
    expect(nudge.role).toBe('user');
    expect(contentText(nudge.content as string)).toBe(EMPTY_OUTPUT_INSTRUCTION);
    expect(result.usage.completionTokens).toBeGreaterThanOrEqual(32768);
  });

  it(`最多提醒 ${EMPTY_OUTPUT_MAX_NUDGES} 次，再空就照旧抛出（交给任务层）`, async () => {
    const seen: LLMRequest[] = [];
    await expect(runAgent({ taskId: 'e2', taskType: 'site', prompt: 'p', sandbox: createFakeSandbox(), llm: scripted([empty()], seen) }))
      .rejects.toBeInstanceOf(LLMEmptyResponseError);
    expect(seen).toHaveLength(EMPTY_OUTPUT_MAX_NUDGES + 1);
  });
});
