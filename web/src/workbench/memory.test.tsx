// 记忆相关的 web 单测（issue #82 第 6、7、8 条 + PR #89 预审 4 条）。
//
// 三个面：
//   1. 设置页：两个开关、按主题分组、逐条删除、清空（带二次确认）、401 回登录、点会话退出设置页
//   2. 无痕：新建对话时可切无痕，提交时 `createConversation(title, true)`；标题栏小标、开关复位
//   3. 回复下方的「已用记忆」小标：有 sources 才显示、点开看来源、删成功消失、删失败给提示
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation, MemorySource, Message } from '@fcloud/shared';
import { api, ApiRequestError } from '../api.js';
import { Workbench } from './Workbench.js';
import { MEMORY_EXPLAIN } from './memory-settings.js';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemorySources } from './panels.js';

const createdAt = '2026-01-01T12:00:00Z';
const conversation: Conversation = { id: 'one', title: '项目一', createdAt, updatedAt: createdAt };

class EventSourceStub extends EventTarget {
  static CLOSED = 2;
  static instances: EventSourceStub[] = [];
  close = vi.fn();
  onerror?: () => void;
  readyState = 1;
  constructor(readonly url: string) {
    super();
    EventSourceStub.instances.push(this);
  }
  emit(event: Record<string, unknown>): void {
    this.dispatchEvent(new MessageEvent('progress', { data: JSON.stringify(event) }));
  }
}

let host: HTMLDivElement;
let root: Root;

async function render(onUnauthorized: () => void = () => undefined): Promise<void> {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/app?conversation=one']}>
        <Workbench email="user@example.test" onUnauthorized={onUnauthorized} />
      </MemoryRouter>,
    );
  });
}

function byLabel(name: string): HTMLElement {
  const found = host.querySelector<HTMLElement>(`[aria-label="${name}"]`);
  if (!found) throw new Error(`Missing: ${name}`);
  return found;
}

function byText(text: string): HTMLElement {
  const found = [...host.querySelectorAll<HTMLElement>('button, label')]
    .find((element) => element.textContent?.includes(text));
  if (!found) throw new Error(`Missing text: ${text}`);
  return found;
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => element.click());
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('EventSource', EventSourceStub);
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal('confirm', () => true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  EventSourceStub.instances = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const baseMemory = { sourceConversationId: null, createdAt, updatedAt: createdAt };

function mockMemory(over: Partial<{
  memoryEnabled: boolean;
  chatSearchEnabled: boolean;
  memories: Array<{ id: number; topic: string; content: string }>;
}> = {}) {
  vi.spyOn(api, 'memory').mockResolvedValue({
    settings: { memoryEnabled: over.memoryEnabled ?? true, chatSearchEnabled: over.chatSearchEnabled ?? true },
    memories: (over.memories ?? []).map((m) => ({ ...m, ...baseMemory })),
    maxMemories: 50,
  });
}

describe('设置 → 记忆：说明、开关、条目增删（issue #82 第 6 条）', () => {
  it('打开设置页能看到说明文字与两个开关', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [conversation] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation, messages: [], tasks: [] });
    mockMemory();

    await render();
    await click(byLabel('记忆设置'));

    expect(host.textContent).toContain(MEMORY_EXPLAIN.what);
    expect(host.textContent).toContain(MEMORY_EXPLAIN.notWhat);
    expect(byLabel('生成并使用记忆')).toBeTruthy();
    expect(byLabel('搜索过去对话')).toBeTruthy();
  });

  it('按主题分组列出条目，逐条删除会调 DELETE /api/memory/:id 并从列表移除', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [conversation] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation, messages: [], tasks: [] });
    mockMemory({
      memories: [
        { id: 1, topic: '工作', content: '做跨境电商，主营母婴' },
        { id: 2, topic: '偏好', content: '喜欢深色简洁风格' },
      ],
    });
    const del = vi.spyOn(api, 'deleteMemory').mockResolvedValue();

    await render();
    await click(byLabel('记忆设置'));

    // 分组标题
    expect(host.textContent).toContain('工作');
    expect(host.textContent).toContain('偏好');
    expect(host.textContent).toContain('2 / 50');

    await click(byLabel('删除记忆「做跨境电商，主营母婴」'));
    expect(del).toHaveBeenCalledWith(1);
    expect(host.textContent).not.toContain('做跨境电商，主营母婴');
    expect(host.textContent).toContain('1 / 50');
  });

  it('清空需要二次确认，确认后调 clearMemories 且列表清空', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [conversation] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation, messages: [], tasks: [] });
    mockMemory({ memories: [{ id: 1, topic: '工作', content: '做跨境电商' }] });
    const clear = vi.spyOn(api, 'clearMemories').mockResolvedValue();

    await render();
    await click(byLabel('记忆设置'));

    await click(byText('清空全部记忆'));
    // 还没确认：还没调接口
    expect(clear).not.toHaveBeenCalled();
    expect(byLabel('确认清空记忆')).toBeTruthy();

    await click(byText('确认清空'));
    expect(clear).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('还没有记忆');
  });

  it('关掉「生成并使用记忆」时调 PUT settings，且搜索开关变灰', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [conversation] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation, messages: [], tasks: [] });
    mockMemory();
    const put = vi.spyOn(api, 'updateMemorySettings').mockResolvedValue({
      settings: { memoryEnabled: false, chatSearchEnabled: true },
    });

    await render();
    await click(byLabel('记忆设置'));

    await act(async () => {
      byLabel('生成并使用记忆').dispatchEvent(new Event('change', { bubbles: true }));
    });
    // checkbox 的 change 需要直接 set 再触发
    const toggle = host.querySelector<HTMLInputElement>('input[aria-label="生成并使用记忆"]')!;
    await act(async () => {
      toggle.click();
    });
    expect(put).toHaveBeenCalledWith({ memoryEnabled: false });
    // 搜索开关被禁用（记忆关了搜索不可用）
    expect(host.querySelector<HTMLInputElement>('input[aria-label="搜索过去对话"]')!.disabled).toBe(true);
  });

  it('没有记忆时显示空态提示', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [conversation] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation, messages: [], tasks: [] });
    mockMemory();
    await render();
    await click(byLabel('记忆设置'));
    expect(host.textContent).toContain('还没有记忆');
  });
});

describe('新对话无痕（issue #82 第 7 条）', () => {
  it('切到无痕后发送：createConversation 带 incognito=true', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [] });
    const create = vi.spyOn(api, 'createConversation').mockResolvedValue({
      conversation: { ...conversation, id: 'incog', incognito: true },
    });
    vi.spyOn(api, 'submitMessage').mockResolvedValue({
      message: { id: 5, conversationId: 'incog', role: 'user', taskId: null, createdAt, content: { type: 'text', text: '你好' } },
      turn: { id: 'turn-incog', conversationId: 'incog' },
    });
    vi.spyOn(api, 'conversation').mockResolvedValue({
      conversation: { ...conversation, id: 'incog', incognito: true },
      messages: [],
      tasks: [],
    });
    mockMemory();

    await render();
    // 新对话草稿态才显示无痕开关
    await click(byText('无痕'));
    expect(byText('无痕').getAttribute('aria-pressed')).toBe('true');

    const area = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, '你好');
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(byLabel('发送'));
    expect(create).toHaveBeenCalledWith('你好', true);
  });

  it('默认（不切）发送时 createConversation 不带 incognito', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [] });
    const create = vi.spyOn(api, 'createConversation').mockResolvedValue({ conversation });
    vi.spyOn(api, 'submitMessage').mockResolvedValue({
      message: { id: 6, conversationId: 'one', role: 'user', taskId: null, createdAt, content: { type: 'text', text: '你好' } },
      turn: { id: 'turn-normal', conversationId: 'one' },
    });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation, messages: [], tasks: [] });
    mockMemory();

    await render();
    const area = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, '你好');
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(byLabel('发送'));
    // 非无痕时只传 title（老行为不变）
    expect(create).toHaveBeenCalledWith('你好');
  });
});

describe('设置页的出口与 401（PR #89 预审第 1、2 条）', () => {
  const mockConversation = (): void => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [conversation] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation, messages: [], tasks: [] });
  };

  it('打开记忆设置后，点侧栏会话或「新对话」都退出设置页', async () => {
    mockConversation();
    mockMemory();

    await render();
    await click(byLabel('记忆设置'));
    expect(host.textContent).toContain(MEMORY_EXPLAIN.what);

    // 点侧栏里的会话 → 主区回到会话，不再是设置页
    const session = host.querySelector<HTMLElement>('.wb-list .wb-row > button')!;
    await click(session);
    expect(host.textContent).not.toContain(MEMORY_EXPLAIN.what);
    expect(host.querySelector('.wb-memory')).toBeNull();

    // 再打开设置，点「新对话」→ 同样退出设置页
    await click(byLabel('记忆设置'));
    expect(host.textContent).toContain(MEMORY_EXPLAIN.what);
    await click(byText('新对话'));
    expect(host.textContent).not.toContain(MEMORY_EXPLAIN.what);
    expect(host.querySelector('.wb-memory')).toBeNull();
  });

  it('手机抽屉里点「记忆设置」→ 抽屉收起、主区显示设置页（线上窄屏反馈）', async () => {
    mockConversation();
    mockMemory();

    await render();
    // 手机布局：点标题栏的「打开会话列表」把侧栏变成抽屉
    await click(byLabel('打开会话列表'));
    const shell = host.querySelector<HTMLElement>('.wb')!;
    expect(shell.className).toContain('drawer');

    await click(byLabel('记忆设置'));
    // 抽屉要收起，否则挡住设置页
    expect(host.querySelector<HTMLElement>('.wb')!.className).not.toContain('drawer');
    expect(host.textContent).toContain(MEMORY_EXPLAIN.what);
    expect(host.querySelector('.wb-memory')).not.toBeNull();

    // 再点一次回到会话：抽屉同样保持收起
    await click(byLabel('记忆设置'));
    expect(host.querySelector<HTMLElement>('.wb')!.className).not.toContain('drawer');
    expect(host.querySelector('.wb-memory')).toBeNull();
  });

  it('加载记忆时 401 → 调 onUnauthorized（回到登录）并给一句人话', async () => {
    mockConversation();
    vi.spyOn(api, 'memory').mockRejectedValue(new ApiRequestError('UNAUTHORIZED', '登录已过期，请重新登录', 401));
    const onUnauthorized = vi.fn();

    await render(onUnauthorized);
    await click(byLabel('记忆设置'));

    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('登录已过期');
  });

  it('删除某条记忆时 401 → 同样调 onUnauthorized', async () => {
    mockConversation();
    mockMemory({ memories: [{ id: 1, topic: '工作', content: '做跨境电商' }] });
    vi.spyOn(api, 'deleteMemory').mockRejectedValue(new ApiRequestError('UNAUTHORIZED', '登录已过期，请重新登录', 401));
    const onUnauthorized = vi.fn();

    await render(onUnauthorized);
    await click(byLabel('记忆设置'));
    await click(byLabel('删除记忆「做跨境电商」'));

    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});

describe('无痕的状态可见（PR #89 预审第 4 条）', () => {
  it('无痕会话的标题栏显示「无痕」小标', async () => {
    const incognitoConversation: Conversation = { ...conversation, id: 'incog', title: '无痕项目', incognito: true };
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [incognitoConversation] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: incognitoConversation, messages: [], tasks: [] });
    mockMemory();

    await render();
    const badge = host.querySelector<HTMLElement>('.wb-incog');
    expect(badge?.textContent).toBe('无痕');
  });

  it('普通会话的标题栏没有「无痕」小标', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [conversation] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation, messages: [], tasks: [] });
    mockMemory();

    await render();
    expect(host.querySelector('.wb-incog')).toBeNull();
  });

  it('建完无痕会话后开关复位为关闭（下一次新对话不会悄悄无痕）', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [] });
    const incognitoConversation: Conversation = { ...conversation, id: 'incog', incognito: true };
    const create = vi.spyOn(api, 'createConversation').mockResolvedValue({ conversation: incognitoConversation });
    vi.spyOn(api, 'submitMessage').mockResolvedValue({
      message: { id: 7, conversationId: 'incog', role: 'user', taskId: null, createdAt, content: { type: 'text', text: '你好' } },
      turn: { id: 'turn-incog-2', conversationId: 'incog' },
    });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: incognitoConversation, messages: [], tasks: [] });
    mockMemory();

    await render();
    await click(byText('无痕'));
    expect(byText('无痕').getAttribute('aria-pressed')).toBe('true');

    const area = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, '你好');
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(byLabel('发送'));
    expect(create).toHaveBeenCalledWith('你好', true);

    // 回到新对话：开关已经复位，再发就是普通会话
    await click(byText('新对话'));
    expect(byText('无痕').getAttribute('aria-pressed')).toBe('false');
  });
});

describe('「已用记忆」里删一条：成功消失、失败给提示（PR #89 预审第 3 条）', () => {
  const sources: MemorySource[] = [
    { kind: 'memory', id: 3, topic: '工作' },
    { kind: 'chat', conversationId: 'old', title: '上次的咖啡馆方案' },
  ];

  const renderWithReply = async (): Promise<void> => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [conversation] });
    const reply: Message = {
      id: 10, conversationId: conversation.id, role: 'assistant', taskId: null, createdAt,
      content: { type: 'text', text: '你之前提到过，是深色简洁风格。', sources },
    };
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation, messages: [reply], tasks: [] });
    mockMemory();
    await render();
    await click(byText('已用记忆'));
  };

  it('删成功后这条从清单消失，计数递减', async () => {
    const del = vi.spyOn(api, 'deleteMemory').mockResolvedValue(undefined);
    await renderWithReply();
    expect(host.textContent).toContain('已用记忆 · 2');

    await click(byLabel('删除记忆「工作」'));

    expect(del).toHaveBeenCalledWith(3);
    expect(host.textContent).toContain('已用记忆 · 1');
    expect(host.querySelector('[aria-label="删除记忆「工作」"]')).toBeNull();
  });

  it('删失败时给一句提示，这条留在清单里（不吞错误）', async () => {
    vi.spyOn(api, 'deleteMemory').mockRejectedValue(new ApiRequestError('NOT_FOUND', '这条记忆已经不在了', 404));
    await renderWithReply();

    await click(byLabel('删除记忆「工作」'));

    expect(host.textContent).toContain('这条记忆已经不在了');
    expect(host.textContent).toContain('已用记忆 · 2');
    expect(host.querySelector('[aria-label="删除记忆「工作」"]')).not.toBeNull();
  });
});

describe('「已用记忆」小标（issue #82 第 8 条）', () => {
  const sources: MemorySource[] = [
    { kind: 'memory', id: 3, topic: '工作' },
    { kind: 'chat', conversationId: 'old', title: '上次的咖啡馆方案' },
  ];

  it('有 sources 时显示「已用记忆 · N」，点开能看到来源；可删记忆', () => {
    const onDelete = vi.fn();
    const html = renderToStaticMarkup(<MemorySources sources={sources} onDelete={onDelete} />);
    expect(html).toContain('已用记忆 · 2');
    // 折叠状态下也把来源渲染出来（只是折叠，不是不渲染）——这里断言两类标签都在
    expect(html).toContain('记忆');
    expect(html).toContain('过去对话');
    expect(html).toContain('上次的咖啡馆方案');
    expect(html).toContain('删除记忆「工作」');
  });

  it('没有 sources 时不渲染任何东西', () => {
    expect(renderToStaticMarkup(<MemorySources sources={[]} />)).toBe('');
  });

  it('助手回复带 sources 时，页面上出现「已用记忆」小标（issue #82 第 8 条）', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [conversation] });
    const reply: Message = {
      id: 10, conversationId: conversation.id, role: 'assistant', taskId: null, createdAt,
      content: { type: 'text', text: '你之前提到过，是深色简洁风格。', sources },
    };
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation, messages: [reply], tasks: [] });
    mockMemory();

    await render();
    expect(host.textContent).toContain('已用记忆 · 2');

    // 点开来源清单
    await click(byText('已用记忆'));
    expect(host.textContent).toContain('上次的咖啡馆方案');
  });
});
