// 漏洞 2（2026-12）：等重活令牌的时间不算进任务时长。
//
// 背景：withOp 等令牌发生在 agent 干活**中途**。令牌不够时一等就是几分钟，
// 而 runAgent 的 deadlineAt 是按墙钟算的 —— 重活还没开始，任务就到点了。
//
// 修复：lifecycle 造一份暂停时钟同时交给 ops 与 runAgent；
//   - 等令牌期间 clock.pause()；拿到后 resume()；
//   - deadlineAt / 时间提醒 / 看门狗都按「有效已用 = 墙钟 - 累计暂停」算。
import { describe, expect, it } from 'vitest';
import type { LLMClient, LLMRequest, LLMResult } from '../llm/types.js';
import { createFakeSandbox } from '../test-support/fakes.js';
import { createPauseClock } from '../queue/pause-clock.js';
import { createOpsRecorder } from './ops.js';
import { isPastDeadline, runAgent } from './loop.js';

/** 每次请求都让假时钟前进 stepMs 的 LLM（模拟「每轮都很慢」）。
 *
 * `during`：第 n 次调用（1 起）时额外执行的副作用 —— 用来模拟「轮与轮之间等令牌」。
 */
function slowLLM(
  clock: { t: number },
  stepMs: number,
  replies: Array<{ content?: string; toolCalls?: Array<{ name: string; args: Record<string, unknown> }> }>,
  during?: (call: number) => void,
): LLMClient & { calls: number } {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    async complete(req: LLMRequest): Promise<LLMResult> {
      calls += 1;
      during?.(calls);
      clock.t += stepMs;
      const reply = replies[Math.min(calls - 1, replies.length - 1)]!;
      return {
        content: reply.content ?? '',
        toolCalls: (reply.toolCalls ?? []).map((c, i) => ({
          id: `c${i}`,
          type: 'function' as const,
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        })),
        usage: { promptTokens: 1, completionTokens: 1 },
        finishReason: reply.content !== undefined ? ('stop' as const) : ('tool_calls' as const),
      } as unknown as LLMResult;
    },
  };
}

describe('isPastDeadline（纯函数）', () => {
  it('没有暂停时就是纯墙钟', () => {
    expect(isPastDeadline({ nowMs: 1_000, startedAt: 0, maxDurationMs: 900 })).toBe(true);
    expect(isPastDeadline({ nowMs: 800, startedAt: 0, maxDurationMs: 900 })).toBe(false);
  });

  it('暂停 3 分钟后，到点判断顺延 3 分钟', () => {
    // 墙钟走了 15 分钟，但其中 3 分钟在等令牌 → 有效已用 12 分钟
    expect(isPastDeadline({ nowMs: 900_000, startedAt: 0, maxDurationMs: 900_000, pausedMs: 0 })).toBe(true);
    expect(isPastDeadline({ nowMs: 900_000, startedAt: 0, maxDurationMs: 900_000, pausedMs: 180_000 })).toBe(false);
    // 再走 3 分钟才真正到点
    expect(isPastDeadline({ nowMs: 1_080_000, startedAt: 0, maxDurationMs: 900_000, pausedMs: 180_000 })).toBe(true);
  });

  it('maxDurationMs 为 0 / 非有限 = 不限，永不判到点', () => {
    expect(isPastDeadline({ nowMs: 1e9, startedAt: 0, maxDurationMs: 0 })).toBe(false);
    expect(isPastDeadline({ nowMs: 1e9, startedAt: 0, maxDurationMs: Number.POSITIVE_INFINITY })).toBe(false);
  });
});

describe('runAgent：等令牌 3 分钟 → deadline 顺延 3 分钟', () => {
  const probe = (cmd: string) => ({ toolCalls: [{ name: 'exec', args: { command: cmd } }] });
  // 三轮：每轮 40 秒 → 无暂停时 120 秒 > 上限 100 秒（第三轮开头判超）
  const replies = [probe('echo 1'), probe('echo 2'), { content: '做完了' }];

  it('轮与轮之间等令牌 3 分钟 → 同样墙钟下有暂停时能跑完，没暂停时就到点', async () => {
    // 有暂停时钟：第 2 次请求前 pause 180 秒（等价于 withOp 等令牌）
    const clock = { t: 0 };
    const pauseClock = createPauseClock(() => clock.t);
    const llm = slowLLM(clock, 40_000, replies, (call) => {
      if (call !== 2) return;
      pauseClock.pause();
      clock.t += 180_000;
      pauseClock.resume();
    });
    const res = await runAgent({
      taskId: 't',
      taskType: 'docx',
      prompt: 'p',
      sandbox: createFakeSandbox(),
      llm,
      maxDurationMs: 100_000,
      clock: pauseClock,
      now: () => clock.t,
    });
    // 墙钟走到 260 秒，但有效已用只有 80 秒 → 没到点，正常收尾
    expect(res.stopReason).toBe('final');
    expect(pauseClock.pausedMs()).toBe(180_000);

    // 对照：同一时间轴、同样等 3 分钟，但不告诉 runAgent（不传 clock）→ 到点
    const clock2 = { t: 0 };
    const llm2 = slowLLM(clock2, 40_000, replies, (call) => {
      if (call === 2) clock2.t += 180_000;
    });
    const res2 = await runAgent({
      taskId: 't2',
      taskType: 'docx',
      prompt: 'p',
      sandbox: createFakeSandbox(),
      llm: llm2,
      maxDurationMs: 100_000,
      now: () => clock2.t,
    });
    expect(res2.stopReason).toBe('duration-budget');
  });

  it('没有等令牌（不暂停）时 deadline 不变：行为与接入前一致', async () => {
    const clock = { t: 0 };
    const pauseClock = createPauseClock(() => clock.t);
    const llm = slowLLM(clock, 40_000, replies);
    const res = await runAgent({
      taskId: 't3',
      taskType: 'docx',
      prompt: 'p',
      sandbox: createFakeSandbox(),
      llm,
      maxDurationMs: 100_000,
      clock: pauseClock,
      now: () => clock.t,
    });
    // 第三轮开头墙钟 80 秒…不对 —— 第 3 轮开头是 80 秒 < 100；跑到 120 秒才超。
    // 这里只需验证「没有暂停时 pausedMs 为 0、deadline 不做顺延」——
    // 也就是与不传时钟完全一致。
    expect(pauseClock.pausedMs()).toBe(0);
    const without = await runAgent({
      taskId: 't4',
      taskType: 'docx',
      prompt: 'p',
      sandbox: createFakeSandbox(),
      llm: slowLLM({ t: 0 }, 40_000, replies),
      maxDurationMs: 100_000,
    });
    expect(without.stopReason).toBe(res.stopReason);
    expect(without.turns).toBe(res.turns);
  });
});
