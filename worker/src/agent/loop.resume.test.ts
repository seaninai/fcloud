// 3.12.0：长任务不丢活 —— 时间感知提醒、抢救阶段、单次请求硬截止、检查点、被打断时的交接摘要。
// 背景：2026-12-15 一份长计算书 docx 跑满 15 分钟，每轮先思考 2–4 分钟再发一个小探查命令，
// 到点时 dist 里 0 个文件，收尾请求被跳过，16 分钟的活全丢了。
import { describe, expect, it } from 'vitest';
import type { ProgressEvent } from '@fcloud/shared';
import {
  FIRST_DRAFT_AT,
  RESCUE_INSTRUCTION,
  RESCUE_MAX_TURNS,
  TIME_UP_NO_ARTIFACT_INSTRUCTION,
  SOFT_LIMIT_INSTRUCTION,
  halfTimeInstruction,
  interruptNote,
  runAgent,
} from './loop.js';
import { createFakeLLM, createFakeSandbox, type ScriptedReply } from '../test-support/fakes.js';
import type { LLMClient, LLMRequest, LLMResult } from '../llm/types.js';

const hasDocx = (files: string[]): boolean => files.some((f) => f.endsWith('.docx'));

/** 每次模型请求让假时钟前进 stepMs（模拟「每轮思考很久」）。 */
function slowLLM(replies: ScriptedReply[], clock: { t: number }, stepMs: number) {
  const inner = createFakeLLM(replies);
  const llm: LLMClient & { requests: typeof inner.requests } = {
    requests: inner.requests,
    async complete(req: LLMRequest): Promise<LLMResult> {
      clock.t += stepMs;
      return inner.complete(req);
    },
  };
  return llm;
}

const probe = (cmd: string): ScriptedReply => ({ toolCalls: [{ name: 'exec', args: { command: cmd } }] });
const texts = (req: { messages: Array<{ role: string; content: unknown }> }): string[] =>
  req.messages.filter((m) => m.role === 'user' && typeof m.content === 'string').map((m) => m.content as string);

describe('时间感知提醒（3.12.0）', () => {
  it('用掉 40% 还没有产物 → 要求先出第一版；用掉 75% 仍没有 → 要求这一轮必须生成', async () => {
    const clock = { t: 0 };
    const sandbox = createFakeSandbox();
    // 每轮 30s，总时长 100s：第 3 轮开始时已用 60s（≥40%），第 4 轮开始时 90s（≥75%）
    const llm = slowLLM([probe('echo 1'), probe('echo 2'), probe('echo 3'), { content: 'x' }], clock, 30_000);
    await runAgent({
      taskId: 't', taskType: 'docx', prompt: 'p', sandbox, llm,
      maxDurationMs: 100_000, hasDeliverable: hasDocx, now: () => clock.t,
    });
    expect(texts(llm.requests[1]!).some((t) => t.includes('第一版'))).toBe(false);
    expect(texts(llm.requests[2]!).some((t) => t.includes('第一版'))).toBe(true);
    expect(texts(llm.requests[3]!)).toContain(TIME_UP_NO_ARTIFACT_INSTRUCTION);
    expect(FIRST_DRAFT_AT).toBeLessThan(0.5);
  });

  it('已经有产物时：不发「先出第一版」，75% 时发普通的收尾指令', async () => {
    const clock = { t: 0 };
    const sandbox = createFakeSandbox({ 'dist/报告.docx': 'x' });
    const llm = slowLLM([probe('echo 1'), probe('echo 2'), probe('echo 3'), { content: 'x' }], clock, 30_000);
    await runAgent({
      taskId: 't', taskType: 'docx', prompt: 'p', sandbox, llm,
      maxDurationMs: 100_000, hasDeliverable: hasDocx, now: () => clock.t,
    });
    const all = llm.requests.flatMap(texts);
    expect(all.some((t) => t.includes('第一版'))).toBe(false);
    expect(texts(llm.requests[3]!)).toContain(SOFT_LIMIT_INSTRUCTION);
  });

  it('已经有产物时：不再发「先出第一版」，改为要求「在已有文件上迭代」并行弃手写 XML 的旧脚本', async () => {
    const clock = { t: 0 };
    const sandbox = createFakeSandbox({ 'dist/报告.docx': 'x' });
    const llm = slowLLM([probe('echo 1'), probe('echo 2'), probe('echo 3'), { content: 'x' }], clock, 30_000);
    await runAgent({
      taskId: 't', taskType: 'docx', prompt: 'p', sandbox, llm,
      maxDurationMs: 100_000, hasDeliverable: hasDocx, now: () => clock.t,
    });
    // 第 3 轮开始已用 60s（≥40% 的一半），这一轮应当拿到「接着在已有文件上改」的提醒
    const atHalf = texts(llm.requests[2]!);
    expect(atHalf).toContain(halfTimeInstruction(60_000, 100_000));
    expect(atHalf.some((t) => t.includes('第一版'))).toBe(false);
    // 提醒里要包含「弃用手写 XML」与「工具操作」两个关键引导
    const instruction = halfTimeInstruction(60_000, 100_000);
    expect(instruction).toContain('弃用它');
    expect(instruction).toContain('template.mjs');
    expect(instruction).toContain('table');
    expect(instruction).toContain('image');
    // 75% 时仍会发收尾指令（不是重复发迭代提醒）
    expect(texts(llm.requests[3]!)).toContain(SOFT_LIMIT_INSTRUCTION);
  });

  it('轮数软上限已经发过、但到 75% 时仍没有产物 → 时间提醒照样发', async () => {
    const clock = { t: 0 };
    const sandbox = createFakeSandbox();
    const llm = slowLLM([probe('echo 1'), probe('echo 2'), probe('echo 3'), { content: 'x' }], clock, 30_000);
    await runAgent({
      taskId: 't', taskType: 'docx', prompt: 'p', sandbox, llm, softTurnLimit: 1,
      maxDurationMs: 100_000, hasDeliverable: hasDocx, now: () => clock.t,
    });
    expect(texts(llm.requests[1]!)).toContain(SOFT_LIMIT_INSTRUCTION);
    expect(texts(llm.requests[3]!)).toContain(TIME_UP_NO_ARTIFACT_INSTRUCTION);
  });

  it('轮数软上限已经发过、且已有产物 → 75% 时不重复发收尾指令', async () => {
    const clock = { t: 0 };
    const sandbox = createFakeSandbox({ 'dist/a.docx': 'x' });
    const llm = slowLLM([probe('echo 1'), probe('echo 2'), probe('echo 3'), { content: 'x' }], clock, 30_000);
    await runAgent({
      taskId: 't', taskType: 'docx', prompt: 'p', sandbox, llm, softTurnLimit: 1,
      maxDurationMs: 100_000, hasDeliverable: hasDocx, now: () => clock.t,
    });
    expect(texts(llm.requests[3]!).filter((t) => t === SOFT_LIMIT_INSTRUCTION)).toHaveLength(1);
  });

  it('不传 hasDeliverable 时行为与以前一致（不发时间提醒）', async () => {
    const clock = { t: 0 };
    const sandbox = createFakeSandbox();
    const llm = slowLLM([probe('echo 1'), probe('echo 2'), probe('echo 3'), { content: 'x' }], clock, 30_000);
    await runAgent({ taskId: 't', taskType: 'site', prompt: 'p', sandbox, llm, maxDurationMs: 100_000, now: () => clock.t });
    const all = llm.requests.flatMap(texts);
    expect(all.some((t) => t.includes('第一版') || t === TIME_UP_NO_ARTIFACT_INSTRUCTION)).toBe(false);
  });
});

describe('抢救阶段（3.12.0）', () => {
  it('到点时 dist 为空 → 再给一段时间带工具生成，生成出来后正常结束', async () => {
    const clock = { t: 0 };
    const sandbox = createFakeSandbox();
    const events: ProgressEvent[] = [];
    const llm = slowLLM([
      probe('echo 想了很久'),
      probe('echo 又想了很久'),
      // 抢救阶段：把文件生成出来，然后收尾
      { toolCalls: [{ name: 'write_file', args: { path: 'dist/计算书.docx', content: 'doc' } }] },
      { content: '已生成第一版计算书，第 5–7 章待补充。' },
    ], clock, 60_000);
    const result = await runAgent({
      taskId: 't', taskType: 'docx', prompt: 'p', sandbox, llm,
      maxDurationMs: 100_000, rescueMs: 240_000, hasDeliverable: hasDocx, now: () => clock.t,
      onEvent: (e) => events.push(e),
    });
    expect(result.rescued).toBe(true);
    expect(result.stopReason).toBe('final');
    expect(result.files).toContain('dist/计算书.docx');
    expect(texts(llm.requests[2]!)).toContain(RESCUE_INSTRUCTION);
    // 抢救请求仍然带工具（不是收尾请求）
    expect(llm.requests[2]!.toolNames.length).toBeGreaterThan(0);
    expect(events.some((e) => e.kind === 'step' && String((e.data as { title: string }).title).includes('抢救'))).toBe(true);
  });

  it('抢救也没生成出来 → 按 duration-budget 结束，只抢救一次，交接摘要写明做到哪了', async () => {
    const clock = { t: 0 };
    const sandbox = createFakeSandbox();
    const replies: ScriptedReply[] = [
      { reasoning: '计划：第 1 章功能单位，第 2 章排放因子……', toolCalls: [{ name: 'write_file', args: { path: 'numbers.mjs', content: 'export const a=1' } }] },
      probe('echo 2'),
      probe('echo 3'),
      probe('echo 4'),
    ];
    const llm = slowLLM(replies, clock, 60_000);
    const result = await runAgent({
      taskId: 't', taskType: 'docx', prompt: 'p', sandbox, llm,
      maxDurationMs: 100_000, rescueMs: 100_000, hasDeliverable: hasDocx, now: () => clock.t,
    });
    expect(result.rescued).toBe(true);
    expect(result.stopReason).toBe('duration-budget');
    expect(llm.requests.filter((r) => texts(r).includes(RESCUE_INSTRUCTION))).toHaveLength(2); // 抢救后的每轮历史里都带着它，但只追加一次
    expect(llm.requests.flatMap(texts).filter((t) => t === RESCUE_INSTRUCTION)).toHaveLength(2);
    expect(result.handoff).toContain('被时限打断');
    expect(result.handoff).toContain('write_file numbers.mjs');
    expect(result.handoff).toContain('第 1 章功能单位');
  });

  it('到点时已经有产物 → 不抢救，照常 duration-budget 收尾', async () => {
    const clock = { t: 0 };
    const sandbox = createFakeSandbox({ 'dist/a.docx': 'x' });
    const llm = slowLLM([probe('echo 1'), probe('echo 2')], clock, 60_000);
    const result = await runAgent({
      taskId: 't', taskType: 'docx', prompt: 'p', sandbox, llm,
      maxDurationMs: 100_000, rescueMs: 100_000, hasDeliverable: hasDocx, now: () => clock.t,
    });
    expect(result.rescued).toBeUndefined();
    expect(result.stopReason).toBe('duration-budget');
  });

  it('轮数上限同样会抢救，抢救最多 RESCUE_MAX_TURNS 轮', async () => {
    const sandbox = createFakeSandbox();
    const llm = createFakeLLM([
      probe('echo 1'),
      ...Array.from({ length: RESCUE_MAX_TURNS }, (_, i) => probe(`echo r${i}`)),
      { content: '收尾' },
    ]);
    const result = await runAgent({
      taskId: 't', taskType: 'docx', prompt: 'p', sandbox, llm,
      maxTurns: 1, rescueMs: 60_000, hasDeliverable: hasDocx,
    });
    expect(result.rescued).toBe(true);
    expect(result.stopReason).toBe('max-turns');
    expect(result.turns).toBe(1 + RESCUE_MAX_TURNS);
  });
});

describe('单次请求硬截止（3.12.0）', () => {
  it('模型请求拖过「时长上限 + 宽限」→ 中止这次请求，按超时结束而不是抛错', async () => {
    const sandbox = createFakeSandbox();
    const hanging: LLMClient = {
      complete: (req) =>
        new Promise<LLMResult>((_, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    };
    const started = Date.now();
    const result = await runAgent({
      taskId: 't', taskType: 'docx', prompt: 'p', sandbox, llm: hanging,
      maxDurationMs: 30, callGraceMs: 30, hasDeliverable: hasDocx,
    });
    expect(result.stopReason).toBe('duration-budget');
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.handoff).toContain('被时限打断');
  });
});

describe('检查点（3.12.0）', () => {
  it('有写操作且超过间隔才保存；只读的轮次不保存', async () => {
    const sandbox = createFakeSandbox({ 'a.txt': 'x' });
    const llm = createFakeLLM([
      { toolCalls: [{ name: 'read_file', args: { path: 'a.txt' } }] },
      { toolCalls: [{ name: 'write_file', args: { path: 'gen.mjs', content: '1' } }] },
      { content: 'done' },
    ]);
    let saved = 0;
    await runAgent({
      taskId: 't', taskType: 'docx', prompt: 'p', sandbox, llm,
      checkpointEveryMs: 0, onCheckpoint: async () => { saved += 1; },
    });
    expect(saved).toBe(1);
  });

  it('检查点抛错不影响任务', async () => {
    const sandbox = createFakeSandbox();
    const llm = createFakeLLM([
      { toolCalls: [{ name: 'write_file', args: { path: 'dist/a.docx', content: '1' } }] },
      { content: 'done' },
    ]);
    const result = await runAgent({
      taskId: 't', taskType: 'docx', prompt: 'p', sandbox, llm,
      checkpointEveryMs: 0, onCheckpoint: async () => { throw new Error('s3 down'); },
    });
    expect(result.stopReason).toBe('final');
  });
});

describe('interruptNote', () => {
  it('写清停止原因、已有文件、最后几步和思路节选（思路过长只留结尾）', () => {
    const note = interruptNote({
      stopReason: 'duration-budget',
      workspaceFiles: '4266\tnumbers.mjs\n59331\tsrc/review.txt\n',
      recentActions: ['exec npm i docx', 'write_file /workspace/numbers.mjs'],
      lastThought: `${'x'.repeat(3000)}最后的计划`,
      hasDeliverable: false,
    });
    expect(note).toContain('已到总时长上限');
    expect(note).toContain('还没有可交付文件');
    expect(note).toContain('numbers.mjs');
    expect(note).toContain('不要从头重写');
    expect(note).toContain('最后的计划');
    expect(note.length).toBeLessThan(2500);
  });
});
