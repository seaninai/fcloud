import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProgressEvent, Task } from '@fcloud/shared';
import { AssistantTurn, ChatTurnTimeline, TurnThought } from './panels.js';

const ts = '2026-12-04T07:10:00.000Z';
const task: Task = {
  id: 't', conversationId: 'c', type: 'site', prompt: '你好', status: 'running', url: null, error: null, attempt: 1,
  tokensIn: 0, tokensOut: 0, createdAt: ts, startedAt: ts, finishedAt: null,
};
let seq = 0;
const ev = (kind: string, data: Record<string, unknown>): ProgressEvent => ({ v: 1, taskId: 't', seq: ++seq, ts, kind, data } as ProgressEvent);

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  seq = 0;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function draw(events: ProgressEvent[], status: Task['status'] = 'running'): Promise<void> {
  await act(async () => root.render(
    <AssistantTurn task={{ ...task, status }} status={status} url={null} events={events} title="t" stopping={false} onPreview={() => undefined} onReplay={() => undefined} />,
  ));
}
const rows = (): string[] => [...host.querySelectorAll('.wb-ent')].map((li) =>
  [...(li.querySelector('summary, .line')?.querySelectorAll('.lb, .fn, .dir, .dt:not(:has(.fn)), .ms') ?? [])].map((n) => n.textContent?.trim()).filter(Boolean).join(' '));

describe('过程时间线（照桌面端）', () => {
  it('Thought 可展开、写文件显示文件名+目录、步骤不占行、验收合并成一行', async () => {
    await draw([
      ev('status', { status: 'running' }),
      ev('step', { title: '第 1 轮：思考中' }),
      ev('thought', { ms: 12_400, text: '先写首页结构，再补样式。' }),
      ev('step', { title: '调用工具 write_file' }),
      ev('tool', { name: 'write_file', summary: 'write_file /workspace/dist/index.html (3.2 KB)', ok: true, durationMs: 141 }),
      ev('step', { title: '第 2 轮：思考中' }),
      ev('tool', { name: 'exec', summary: 'exec cd /workspace/dist && node --check main.js', ok: true, durationMs: 265, target: 'cd /workspace/dist && node --check main.js' }),
      ev('tool', { name: 'verify.desktop.open', summary: '桌面宽度（1440px）页面打开正常', ok: true, durationMs: 2297 }),
      ev('tool', { name: 'verify.mobile.overflow', summary: '手机有横向溢出', ok: false, durationMs: 2297 }),
    ]);
    const lines = rows();
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^Thought 先写首页结构，再补样式。 · 12s$/);
    expect(lines[1]).toBe('Write index.html dist · 3.2 KB · 141ms');
    expect(lines[2]).toBe('Terminal cd /workspace/dist && node --check main.js · 265ms');
    expect(lines[3]).toBe('FinalCheck 1 项未通过 · 共 2 项 · 2.3s');
    expect(host.textContent).not.toContain('调用工具');
    expect(host.querySelector('.k-thought .detail')?.textContent).toBe('先写首页结构，再补样式。');
    expect(host.querySelector('.k-verify')?.classList.contains('bad')).toBe(true);
    expect(host.querySelector('.k-verify .detail')?.textContent).toBe('✓ 桌面宽度（1440px）页面打开正常\n✗ 手机有横向溢出');
  });

  it('正在思考时显示计时的 Thinking 行，状态行也是 Thinking…', async () => {
    await draw([ev('status', { status: 'running' }), ev('step', { title: '第 3 轮：思考中' })]);
    expect(rows()[0]).toMatch(/^Thinking \d+(m \d+)?s$/);
    expect(host.querySelector('.wb-working')?.textContent).toContain('Thinking…');
  });

  it('工具记录超过 40 条时分页；做完自动折叠', async () => {
    const many = Array.from({ length: 85 }, (_, i) => ev('tool', {
      name: 'exec', summary: `exec echo ${i}`, ok: true, durationMs: 10, target: `echo ${i}`,
    }));
    await draw(many);
    expect(host.querySelector('.wb-pager')?.textContent).toContain('过程 81–85 / 共 85 条');
    expect(rows()).toHaveLength(5);

    const earlier = [...host.querySelectorAll<HTMLButtonElement>('.wb-pager button')].find((b) => b.textContent === '更早')!;
    await act(async () => earlier.click());
    expect(host.querySelector('.wb-pager')?.textContent).toContain('过程 41–80 / 共 85 条');
    expect(rows()).toHaveLength(40);

    const latest = [...host.querySelectorAll<HTMLButtonElement>('.wb-pager button')].find((b) => b.textContent === '最新')!;
    await act(async () => latest.click());
    expect(rows()).toHaveLength(5);

    await draw(many, 'done');
    expect(host.querySelector('.wb-fold')?.classList.contains('closed')).toBe(true);
    expect(host.querySelector('.wb-worked')).not.toBeNull();
  });
  it('思考进行中：Thinking 行实时显示最新思考；开始写工具参数时状态行是 Writing X…', async () => {
    const events = [ev('status', { status: 'running' }), ev('step', { title: '第 1 轮：思考中' }), ev('thought', { ms: 4000, text: '先看看页面结构', live: true })];
    await draw(events);
    expect(rows()[0]).toMatch(/^Thinking 先看看页面结构 \d+(m \d+)?s$/);
    await draw([...events, ev('thought', { ms: 8000, text: '决定先写首页', live: true })]);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toContain('决定先写首页');
    await draw([...events, ev('thought', { ms: 9000, text: '先看看页面结构，决定先写首页' }), ev('step', { title: '生成工具调用 write_file' })]);
    expect(rows()).toEqual(['Thought 先看看页面结构，决定先写首页 · 9.0s']);
    expect(host.querySelector('.wb-working')?.textContent).toContain('Writing write_file…');
  });
});

describe('对话回合的思考链（#51）', () => {
  it('进行中显示 Thinking + 预览，结束后变成 Thought · 耗时，可展开全文', async () => {
    await act(async () => root.render(<TurnThought thought={{ ms: 1200, text: '先想想用户要什么', live: true, since: Date.now() - 1200 }} />));
    expect(host.textContent).toContain('Thinking');
    expect(host.textContent).toContain('先想想用户要什么');
    expect(host.querySelector('details')).toBeNull();

    await act(async () => root.render(<TurnThought thought={{ ms: 3200, text: '先想想用户要什么\n然后直接回答', live: false, since: 0 }} />));
    expect(host.textContent).toContain('Thought');
    expect(host.textContent).toContain('3.2s');
    expect(host.querySelector('details .detail')?.textContent).toBe('先想想用户要什么\n然后直接回答');
  });
});

describe('3.16 计时', () => {
  it('重试过的任务：从提交算到结束，不是只算最后一次尝试', async () => {
    const failed: Task = { ...task, status: 'failed', attempt: 3, createdAt: '2026-12-04T07:00:00.000Z', startedAt: '2026-12-04T07:14:00.000Z', finishedAt: '2026-12-04T07:20:03.000Z' };
    await act(async () => root.render(
      <AssistantTurn task={failed} status="failed" url={null} events={[]} title="t" stopping={false} onPreview={() => undefined} onReplay={() => undefined} />,
    ));
    const label = host.querySelector('.wb-worked')?.textContent ?? '';
    expect(label).toContain('20m');
    expect(label).not.toContain('6m');
  });

  it('对话回复：从用户发消息算起，思考时间也算进去', async () => {
    const tool = { name: 'build', ts: '2026-12-04T07:00:08.000Z', data: { durationMs: 35 } } as never;
    await act(async () => root.render(
      <ChatTurnTimeline active={false} toolEvents={[tool]} startedAt="2026-12-04T07:00:00.000Z" finishedAt="2026-12-04T07:00:08.035Z" />,
    ));
    const label = host.querySelector('.wb-worked')?.textContent ?? '';
    expect(label).toMatch(/8(\.0)?s/);
    expect(label).not.toContain('35ms');
  });
});
