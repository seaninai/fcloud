import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation, Task } from '@fcloud/shared';
import { AssistantTurn, SessionList } from './panels.js';

const ts = '2026-12-09T07:10:00.000Z';
const conv = (title: string): Conversation => ({ id: 'c1', title, createdAt: ts, updatedAt: ts });

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const list = (title: string) => (
  <SessionList
    conversations={[conv(title)]} selectedId="c1" dotFor={() => null} busy={false}
    onSelect={() => undefined} onDelete={() => undefined} onRenameRequest={() => undefined}
  />
);
const shown = (): string => host.querySelector('.wb-row .tt [aria-hidden]')?.textContent ?? host.querySelector('.wb-row .tt')?.textContent ?? '';

describe('会话自动命名（2.8.0）', () => {
  it('首次渲染直接显示标题，不打字', async () => {
    await act(async () => root.render(list('帮我做一个高端香水品牌的官网')));
    expect(host.querySelector('.wb-row .tt.typing')).toBeNull();
    expect(shown()).toBe('帮我做一个高端香水品牌的官网');
  });

  it('标题变化后逐字打出新标题，打完恢复普通文本', async () => {
    vi.useFakeTimers();
    await act(async () => root.render(list('帮我做一个高端香水品牌的官网')));
    await act(async () => root.render(list('高端香水品牌官网')));
    expect(host.querySelector('.wb-row .tt.typing')).not.toBeNull();
    // 屏幕阅读器始终拿到完整标题
    expect(host.querySelector('.wb-row .tt')?.textContent).toContain('高端香水品牌官网');
    await act(async () => { vi.advanceTimersByTime(60); });
    expect(shown().length).toBeGreaterThan(0);
    expect(shown().length).toBeLessThan(8);
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(host.querySelector('.wb-row .tt.typing')).toBeNull();
    expect(host.querySelector('.wb-row .tt')?.textContent).toBe('高端香水品牌官网');
  });
});

describe('时间线不再有停止按钮（停止只在输入框）', () => {
  it('进行中的回合只显示状态行', async () => {
    const task: Task = {
      id: 't', conversationId: 'c1', type: 'site', prompt: '你好', status: 'running', url: null, error: null, attempt: 1,
      tokensIn: 0, tokensOut: 0, createdAt: ts, startedAt: ts, finishedAt: null,
    };
    await act(async () => root.render(
      <AssistantTurn task={task} status="running" url={null} events={[]} title="t" stopping={false} onPreview={() => undefined} onReplay={() => undefined} />,
    ));
    expect(host.querySelector('.wb-working')).not.toBeNull();
    expect(host.querySelector('.wb-working button')).toBeNull();
  });
});
