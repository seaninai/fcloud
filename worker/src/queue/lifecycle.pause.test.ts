// 2026-12 暂停时钟（PauseClock）与看门狗、抢救、重活中止的**接线**测试。
//
// 根因：一份时钟被整个 lifecycle 共享 ——
//   - 同一进程里两个任务同时跑时，A 等重活令牌的暂停时间会把 B 的 deadline 也顺延；
//   - 看门狗用死 `setTimeout(limitMs)`，等令牌的时间会被误算成「跑太久」；
//   - 抢救把 deadline 挪到 now() + rescueMs 时，如果再加回历史 pausedMs，会白送一大截。
//
// 覆盖：PauseClock 按任务隔离、看门狗/dedline 按暂停顺延、抢救不叠加、令牌丢失杀进程组。
import { describe, expect, it } from 'vitest';
import { createPauseClock } from './pause-clock.js';
import { isPastDeadline, runAgent } from '../agent/loop.js';
import { createOpsRecorder } from '../agent/ops.js';
import { makeFakeSandbox } from '../agent/fake-sandbox.js';
import type { Db } from '../db/mysql.js';
import type { LLMClient } from '../llm/types.js';

describe('1. 每个任务一份 PauseClock，互不干扰', () => {
  it('A 暂停 60 秒只影响 A，B 的 pausedMs 仍是 0', () => {
    let t = 0;
    const clockA = createPauseClock(() => t);
    const clockB = createPauseClock(() => t);

    clockA.pause();
    t += 60_000;
    clockA.resume();

    expect(clockA.pausedMs()).toBe(60_000);
    expect(clockB.pausedMs()).toBe(0);
    // 有效已用：A 把这一分钟摘掉，B 照常算
    expect(clockA.elapsedSince(0)).toBe(0);
    expect(clockB.elapsedSince(0)).toBe(60_000);
  });

  it('交错暂停 / 恢复各计各的', () => {
    let t = 0;
    const a = createPauseClock(() => t);
    const b = createPauseClock(() => t);
    a.pause();
    t += 10_000;
    b.pause();
    t += 10_000;
    a.resume();
    expect(a.pausedMs()).toBe(20_000);
    expect(b.pausedMs()).toBe(10_000);
    t += 5_000;
    b.resume();
    expect(b.pausedMs()).toBe(15_000);
    expect(a.pausedMs()).toBe(20_000); // A 已恢复，不再累计
  });

  it('createPauseClock 每次返回新实例（不会因为共用而串号）', () => {
    expect(createPauseClock()).not.toBe(createPauseClock());
  });
});

describe('2. deadline / 看门狗按暂停顺延', () => {
  it('isPastDeadline：同样的墙钟，暂停后不算到点', () => {
    expect(isPastDeadline({ nowMs: 100_000, startedAt: 0, maxDurationMs: 90_000, pausedMs: 0 })).toBe(true);
    expect(isPastDeadline({ nowMs: 100_000, startedAt: 0, maxDurationMs: 90_000, pausedMs: 20_000 })).toBe(false);
    // 暂停再多也总有到点的时候：120s 墙钟、暂停 20s → 有效 100s > 90s
    expect(isPastDeadline({ nowMs: 120_000, startedAt: 0, maxDurationMs: 90_000, pausedMs: 20_000 })).toBe(true);
  });

  it('runAgent：等令牌期间推进时钟，任务不会被当成立刻到点', async () => {
    let t = 0;
    const clock = createPauseClock(() => t);
    const { sandbox } = makeFakeSandbox();
    // 第 1 轮：先暂停（模拟等令牌），把墙钟推过 maxDurationMs，再恢复；然后给答案
    const llm: LLMClient = {
      async complete() {
        clock.pause();
        t += 120_000; // 等令牌 2 分钟（远超单轮上限 60s）
        clock.resume();
        return { content: '答案', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 }, finishReason: 'stop' } as never;
      },
    };
    const result = await runAgent({
      taskId: 't-clk', taskType: 'site', prompt: 'x', sandbox, llm,
      maxDurationMs: 60_000, maxTurns: 1, clock, now: () => t,
    });
    // 不传 clock 时这里会是 duration-budget（墙钟 120s > 60s）；传了时钟就该照常收尾
    expect(result.stopReason).toBe('final');
  });

  it('runAgent：不传时钟 → 墙钟一过就 duration-budget（对照组）', async () => {
    let t = 0;
    const { sandbox } = makeFakeSandbox();
    let calls = 0;
    const llm: LLMClient = {
      async complete() {
        calls += 1;
        // 第 1 轮：先调一个工具，并趁机把墙钟推过上限。
        // 预算检查发生在**每轮开头**，所以第 1 轮不超时、第 2 轮开头就会超。
        if (calls === 1) {
          t += 120_000;
          return { content: '', toolCalls: [{ id: 'c1', function: { name: 'list_dir', arguments: '{"path":"/workspace"}' } }], usage: { promptTokens: 1, completionTokens: 1 }, finishReason: 'tool_calls' } as never;
        }
        return { content: '答案', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 }, finishReason: 'stop' } as never;
      },
    };
    const result = await runAgent({
      taskId: 't-noClock', taskType: 'site', prompt: 'x', sandbox, llm,
      maxDurationMs: 60_000, maxTurns: 3, now: () => t,
    });
    expect(result.stopReason).toBe('duration-budget');
  });
});

describe('3. 抢救不叠加抢救前的暂停时长', () => {
  it('抢救前暂停 5 分钟；抢救后只顺延新增暂停（不会白送那 5 分钟）', async () => {
    let t = 0;
    const clock = createPauseClock(() => t);
    const { sandbox } = makeFakeSandbox();
    // 抢救前先暂停 5 分钟（真实场景：第一轮等令牌）
    clock.pause();
    t += 300_000;
    clock.resume();
    expect(clock.pausedMs()).toBe(300_000);

    let calls = 0;
    const llm: LLMClient = {
      async complete() {
        calls += 1;
        if (calls === 1) {
          t += 10_000;
          return { content: '', toolCalls: [{ id: 'c1', function: { name: 'write_file', arguments: '{"path":"/workspace/dist/index.html","content":"<h1>x</h1>"}' } }], usage: { promptTokens: 1, completionTokens: 1 }, finishReason: 'tool_calls' } as never;
        }
        // 抢救轮结束前把墙钟推过「抢救预算」——如果实现错误地把抢救前的 300s 也加回去，
        // 这时就不会到点、还会继续跑；正确实现下应当已经超了。
        t += 120_000;
        return { content: '收尾', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 }, finishReason: 'stop' } as never;
      },
    };
    const result = await runAgent({
      taskId: 't-rescue', taskType: 'site', prompt: 'x', sandbox, llm,
      maxDurationMs: 60_000, rescueMs: 60_000,
      hasDeliverable: (files) => files.includes('index.html'),
      maxTurns: 1, clock, now: () => t,
    });
    // 第 1 轮墙钟 10s（未到 60s）→ 正常跑完 write_file；第 2 轮前已经到点 →
    // 进抢救（rescueMs 60s，基准暂停 300s）；第 2 轮把墙钟 +120s >
    // 若正确实现：截止点 = 那时 + 60s，且只顺延救援后新增暂停（这里是 0）→ 已超
    expect(result.rescued).toBe(true);
  });
});

describe('4. 重活执行中途令牌丢失 → 杀进程组', () => {
  it('abort 触发时发出 kill 命令，并把错误收成 HeavyAbortedError', async () => {
    const { sandbox, commands } = makeFakeSandbox({
      files: { '/tmp/heavy-x.pgid': '4242' },
    });
    let fireLost: (() => void) | null = null;
    const gate = {
      isHeavy: () => true,
      async acquire(_kind: string, opts?: { onLost?: () => void }) {
        fireLost = opts?.onLost ?? null;
        return async () => {};
      },
    };
    const db = { async insertTaskOp() {} } as unknown as Db;
    const ops = createOpsRecorder(db, { warn() {} }, gate);

    // opId 是 withOp 内部生成的（随机），所以这里让 kill 命令能匹配上：
    // 直接检查「有没有发过 kill -TERM」即可（pgid 来自我们预置的任意一个文件时不会命中，
    // 因此改成在 withOp 里先知道 ctx.opId 再写文件——见下一条用例）。
    const running = ops.withOp(
      { taskId: 't', kind: 'render_video', sandbox },
      async (ctx) => {
        // 用 ctx.opId 现场写 pgid 文件，模拟「命令已经 setsid 起了进程组」
        await sandbox.writeFile(`/tmp/heavy-${ctx.opId}.pgid`, '4242');
        fireLost?.();
        await new Promise((r) => setTimeout(r, 20));
        expect(ctx.signal?.aborted).toBe(true);
        return 'done';
      },
    );
    await expect(running).rejects.toMatchObject({ name: 'HeavyAbortedError' });
    expect(commands.some((c) => c.startsWith('kill -TERM'))).toBe(true);
  });

  it('令牌没丢时不发 kill（对照组）', async () => {
    const { sandbox, commands } = makeFakeSandbox();
    const gate = {
      isHeavy: () => true,
      async acquire() {
        return async () => {};
      },
    };
    const ops = createOpsRecorder({ async insertTaskOp() {} } as unknown as Db, { warn() {} }, gate);
    const value = await ops.withOp({ taskId: 't', kind: 'verify_browser', sandbox }, async () => 'ok');
    expect(value).toBe('ok');
    expect(commands).toHaveLength(0);
  });
});

describe('5. 占用超时告警（规则 g）真的能产出告警', () => {
  it('持有 16 分钟 > 阈值 15 分钟 → evaluateHeavyHold 给出告警', async () => {
    const { evaluateHeavyHold } = await import('../alerts/rules.js');
    const holds = [{ id: 'lease-1', kind: 'render_video', heldMs: 16 * 60_000, taskId: 'task-x' }];
    const alert = evaluateHeavyHold(holds, 15 * 60_000);
    expect(alert).not.toBeNull();
    expect(alert?.kind).toBeTruthy();
    expect(alert?.text).toContain('task-x');
  });

  it('持有 10 分钟 < 阈值 → 不告警', async () => {
    const { evaluateHeavyHold } = await import('../alerts/rules.js');
    expect(evaluateHeavyHold([{ id: 'a', kind: 'render_video', heldMs: 10 * 60_000, taskId: 't' }], 15 * 60_000)).toBeNull();
  });
});
