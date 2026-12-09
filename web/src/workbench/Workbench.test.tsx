import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation, Message, ProgressEvent, Task, TurnToolEvent } from '@fcloud/shared';
import { api, ApiRequestError, type ConversationDetail } from '../api.js';
import { Workbench } from './Workbench.js';

const createdAt = '2026-01-01T12:00:00Z';
const first: Conversation = { id: 'one', title: '项目一', createdAt, updatedAt: createdAt };
const second: Conversation = { ...first, id: 'two', title: '项目二' };
const task: Task = {
  id: 'site-task', conversationId: first.id, type: 'site', prompt: '做网站', status: 'queued',
  url: null, error: null, attempt: 1, tokensIn: 0, tokensOut: 0, createdAt, startedAt: null, finishedAt: null,
};
const message: Message = {
  id: 1, conversationId: first.id, role: 'user', taskId: task.id, createdAt,
  content: { type: 'text', text: task.prompt },
};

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

  emit(event: ProgressEvent | Record<string, unknown>): void {
    this.dispatchEvent(new MessageEvent('progress', { data: JSON.stringify(event) }));
  }
}

let host: HTMLDivElement;
let root: Root;

async function render(path = '/app'): Promise<void> {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Workbench email="user@example.test" onUnauthorized={() => undefined} />
      </MemoryRouter>,
    );
  });
}

function button(name: string): HTMLButtonElement {
  const found = [...host.querySelectorAll('button')]
    .find((element) => element.getAttribute('aria-label') === name || element.textContent?.trim() === name);
  if (!found) throw new Error(`Missing button: ${name}`);
  return found;
}

async function type(text: string): Promise<void> {
  const area = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text);
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function fill(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function key(input: HTMLInputElement, name: string, init: KeyboardEventInit = {}): Promise<void> {
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }));
    await Promise.resolve();
  });
}

async function click(name: string): Promise<void> {
  await act(async () => button(name).click());
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('EventSource', EventSourceStub);
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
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

describe('工作台', () => {

  it('会话重命名：铅笔 → 输入 → 保存，侧栏与标题同步更新', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first, second] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: first, messages: [], tasks: [] });
    const renamed = { ...first, title: '新的会话名', updatedAt: '2026-01-02T00:00:00Z' };
    const rename = vi.spyOn(api, 'renameConversation').mockResolvedValue({ conversation: renamed });

    await render('/app?conversation=one');
    await click('更多操作：「项目一」');
    await click('重命名会话「项目一」');
    const input = host.querySelector<HTMLInputElement>('input[aria-label="会话名称"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '新的会话名');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('保存会话名称');

    expect(rename).toHaveBeenCalledWith('one', '新的会话名');
    expect(host.querySelector('h1')?.textContent).toBe('新的会话名');
    expect(host.textContent).toContain('新的会话名');
    expect(host.querySelector('input[aria-label="会话名称"]')).toBeNull();
  });

  it('重命名弹窗：预填全选、200 字计数、空值校验、Enter 保存、Esc 取消', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first, second] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: first, messages: [], tasks: [] });
    const renamed = { ...first, title: '改好的名字' };
    const rename = vi.spyOn(api, 'renameConversation').mockResolvedValue({ conversation: renamed });

    await render('/app?conversation=one');
    await click('更多操作：「项目一」');
    await click('重命名会话「项目一」');
    const input = host.querySelector<HTMLInputElement>('input[aria-label="会话名称"]')!;
    expect(input.maxLength).toBe(200);
    expect(input.value).toBe('项目一');
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    expect(host.textContent).toContain('3/200');

    await fill(input, '   ');
    await click('保存会话名称');
    expect(rename).not.toHaveBeenCalled();
    expect(host.textContent).toContain('标题不能为空');
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();

    await fill(input, '改好的名字');
    expect(host.textContent).toContain('5/200');
    await key(input, 'Enter');
    expect(rename).toHaveBeenCalledWith('one', '改好的名字');
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector('h1')?.textContent).toBe('改好的名字');
  });

  it('重命名弹窗：Esc 取消、IME 组字时 Enter 不提交、失败留在弹窗里给提示', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: first, messages: [], tasks: [] });
    const rename = vi.spyOn(api, 'renameConversation').mockRejectedValue(new ApiRequestError('FAILED', '这个名字不行', 422));

    await render('/app?conversation=one');
    await click('更多操作：「项目一」');
    await click('重命名会话「项目一」');
    let input = host.querySelector<HTMLInputElement>('input[aria-label="会话名称"]')!;

    await fill(input, '组字中');
    await key(input, 'Enter', { isComposing: true });
    expect(rename).not.toHaveBeenCalled();
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();

    await key(input, 'Escape');
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(rename).not.toHaveBeenCalled();

    await click('更多操作：「项目一」');
    await click('重命名会话「项目一」');
    input = host.querySelector<HTMLInputElement>('input[aria-label="会话名称"]')!;
    await fill(input, '失败的名字');
    await key(input, 'Enter');
    expect(rename).toHaveBeenCalledWith('one', '失败的名字');
    expect(host.textContent).toContain('这个名字不行');
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    expect(host.querySelector('h1')?.textContent).toBe('项目一');
  });

  it('重命名保存中禁用输入和保存按钮，成功后侧栏与标题即时更新', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: first, messages: [], tasks: [] });
    let finish!: (value: { conversation: Conversation }) => void;
    const rename = vi.spyOn(api, 'renameConversation').mockReturnValue(new Promise((resolve) => { finish = resolve; }));

    await render('/app?conversation=one');
    await click('更多操作：「项目一」');
    await click('重命名会话「项目一」');
    const input = host.querySelector<HTMLInputElement>('input[aria-label="会话名称"]')!;
    await fill(input, '保存中的名字');
    await key(input, 'Enter');

    expect(rename).toHaveBeenCalledWith('one', '保存中的名字');
    expect(input.disabled).toBe(true);
    expect(button('保存会话名称').disabled).toBe(true);

    await act(async () => finish({ conversation: { ...first, title: '保存中的名字' } }));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector('h1')?.textContent).toBe('保存中的名字');
  });

  it('删除弹窗：取消 / Esc / 点遮罩都不调接口，确认后才删', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first, second] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: first, messages: [], tasks: [] });
    const remove = vi.spyOn(api, 'deleteConversation').mockResolvedValue();
    const confirmSpy = vi.spyOn(window, 'confirm');

    await render('/app?conversation=one');
    await click('更多操作：「项目一」');
    await click('删除会话「项目一」');
    expect(host.querySelector('[role="alertdialog"]')).not.toBeNull();
    await click('取消');
    expect(remove).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();

    await click('更多操作：「项目一」');
    await click('删除会话「项目一」');
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(remove).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();

    await click('更多操作：「项目一」');
    await click('删除会话「项目一」');
    await act(async () => {
      host.querySelector('.wb-modal-layer')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(remove).not.toHaveBeenCalled();
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('删除失败留在弹窗里给提示；删最后一个会话退回新对话草稿', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: first, messages: [], tasks: [] });
    const remove = vi.spyOn(api, 'deleteConversation').mockRejectedValue(new ApiRequestError('FAILED', '删不掉这个会话', 500));

    await render('/app?conversation=one');
    await click('更多操作：「项目一」');
    await click('删除会话「项目一」');
    await click('删除');
    expect(host.textContent).toContain('删不掉这个会话');
    expect(host.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(host.querySelector('h1')?.textContent).toBe('项目一');

    remove.mockResolvedValue();
    await click('删除');
    expect(remove).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(host.querySelector('h1')?.textContent).toBe('新对话');
    expect(host.textContent).toContain('有什么可以帮你');
  });

  it('对话优先：新建会话说「你好」只流式回复、不建任务（#43）', async () => {
    const fresh = { ...first, id: 'chat', title: '你好' };
    const userMessage: Message = { id: 7, conversationId: 'chat', role: 'user', taskId: null, createdAt, content: { type: 'text', text: '你好' } };
    const reply: Message = { id: 8, conversationId: 'chat', role: 'assistant', taskId: null, createdAt, content: { type: 'text', text: '你好！有什么可以帮你？' } };
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [] });
    vi.spyOn(api, 'createConversation').mockResolvedValue({ conversation: fresh });
    vi.spyOn(api, 'submitMessage').mockResolvedValue({ message: userMessage, turn: { id: 'turn-1', conversationId: 'chat' } });
    const load = vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: fresh, messages: [userMessage], tasks: [] });

    await render('/app');
    await type('你好');
    await click('发送');
    const source = EventSourceStub.instances.find((item) => item.url.includes('/api/turns/turn-1/events'));
    expect(source?.url).toContain('conversationId=chat');
    expect(host.querySelector('[aria-label="正在回复"]')).not.toBeNull();

    const base = { v: 1, turnId: 'turn-1', ts: createdAt };
    await act(async () => {
      source!.emit({ ...base, seq: 1, kind: 'text', data: { delta: '你好！' } });
      source!.emit({ ...base, seq: 2, kind: 'text', data: { delta: '有什么可以帮你？' } });
      source!.emit({ ...base, seq: 2, kind: 'text', data: { delta: '（重复的不该拼进来）' } });
    });
    expect(host.textContent).toContain('你好！有什么可以帮你？');
    expect(host.textContent).not.toContain('重复的');

    load.mockResolvedValue({ conversation: fresh, messages: [userMessage, reply], tasks: [] });
    await act(async () => source!.emit({ ...base, seq: 3, kind: 'done', data: { status: 'done', taskId: null } }));
    expect(source!.close).toHaveBeenCalled();
    expect(host.querySelector('[aria-label="正在回复"]')).toBeNull();
    expect(host.textContent?.match(/有什么可以帮你/g)).toHaveLength(1);
    expect(EventSourceStub.instances.some((item) => item.url.includes('/api/tasks/'))).toBe(false);
  });

  it('对话回合里模型决定动手：结束后刷新并订阅新任务（#43）', async () => {
    const userMessage: Message = { id: 9, conversationId: first.id, role: 'user', taskId: null, createdAt, content: { type: 'text', text: '帮我做个咖啡馆网站' } };
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    const load = vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: first, messages: [], tasks: [] });
    vi.spyOn(api, 'submitMessage').mockResolvedValue({ message: userMessage, turn: { id: 'turn-2', conversationId: first.id } });

    await render('/app?conversation=one');
    await type('帮我做个咖啡馆网站');
    await click('发送');
    const turnSource = EventSourceStub.instances.find((item) => item.url.includes('/api/turns/turn-2/events'))!;
    load.mockResolvedValue({ conversation: first, messages: [{ ...userMessage, taskId: task.id }], tasks: [task] });
    await act(async () => {
      turnSource.emit({ v: 1, turnId: 'turn-2', ts: createdAt, seq: 1, kind: 'text', data: { delta: '好的，马上开始。' } });
      turnSource.emit({ v: 1, turnId: 'turn-2', ts: createdAt, seq: 2, kind: 'done', data: { status: 'done', taskId: task.id } });
    });
    expect(EventSourceStub.instances.some((item) => item.url.endsWith(`/api/tasks/${task.id}/events`))).toBe(true);
  });

  it('对话回合失败时提示一句人话（#43）', async () => {
    const userMessage: Message = { id: 10, conversationId: first.id, role: 'user', taskId: null, createdAt, content: { type: 'text', text: '在吗' } };
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: first, messages: [], tasks: [] });
    vi.spyOn(api, 'submitMessage').mockResolvedValue({ message: userMessage, turn: { id: 'turn-3', conversationId: first.id } });
    await render('/app?conversation=one');
    await type('在吗');
    await click('发送');
    const source = EventSourceStub.instances.find((item) => item.url.includes('/api/turns/turn-3/events'))!;
    await act(async () => source.emit({ v: 1, turnId: 'turn-3', ts: createdAt, seq: 1, kind: 'done', data: { status: 'failed', taskId: null, error: '大模型请求失败' } }));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('大模型请求失败');
  });
  it('新建、切换、删除会话，忽略已切换会话的晚到响应', async () => {
    const newConversation = { ...first, id: 'three', title: '新会话 1' };
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first, second] });
    const create = vi.spyOn(api, 'createConversation').mockResolvedValue({ conversation: newConversation });
    const remove = vi.spyOn(api, 'deleteConversation').mockResolvedValue();
    const confirmSpy = vi.spyOn(window, 'confirm');
    const submit = vi.spyOn(api, 'submitMessage').mockResolvedValue({ message: { ...message, conversationId: 'three' }, task: { ...task, conversationId: 'three' } });
    let firstResponse: ((detail: ConversationDetail) => void) | undefined;
    vi.spyOn(api, 'conversation').mockImplementation((id) => {
      if (id === first.id) return new Promise((resolve) => { firstResponse = resolve; });
      return Promise.resolve({ conversation: id === second.id ? second : newConversation, messages: [], tasks: [] });
    });

    await render('/app?conversation=one');
    expect(host.querySelector('h1')?.textContent).toBe('项目一');
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>('nav button')].find((item) => item.textContent?.startsWith('项目二'))?.click());
    await act(async () => firstResponse?.({ conversation: first, messages: [message], tasks: [task] }));
    expect(host.querySelector('h1')?.textContent).toBe('项目二');
    expect(host.textContent).not.toContain('做网站');
    expect(EventSourceStub.instances).toHaveLength(0);
    await click('新对话');
    expect(host.querySelector('h1')?.textContent).toBe('新对话');
    await type('做一个咖啡馆网站');
    await click('发送');
    expect(create).toHaveBeenCalledWith('做一个咖啡馆网站');
    expect(submit).toHaveBeenCalledWith('three', '做一个咖啡馆网站', undefined);
    expect(host.querySelector('h1')?.textContent).toBe('新会话 1');
    await click('更多操作：「新会话 1」');
    await click('删除会话「新会话 1」');
    expect(host.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(host.textContent).toContain('删除后无法恢复');
    await click('删除');
    expect(remove).toHaveBeenCalledWith('three');
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(host.querySelector('h1')?.textContent).toBe('项目一');
  });

  it('恢复活动任务，呈现步骤和折叠的工具调用，再保留 SSE 终态和沙箱预览', async () => {
    const detail = { conversation: first, messages: [message], tasks: [task] };
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    const load = vi.spyOn(api, 'conversation').mockResolvedValue(detail);
    await render('/app?conversation=one');
    const source = EventSourceStub.instances[0]!;
    expect(source.url).toBe('/api/tasks/site-task/events');
    expect(host.textContent).toContain('做网站');
    expect(host.textContent).toContain('排队中');
    // 和桌面端一样没有「产物类型」模式选择
    expect(host.querySelector('[aria-label^="产物类型"]')).toBeNull();
    const event = { v: 1, taskId: task.id, ts: createdAt } as const;
    await act(async () => {
      source.emit({ ...event, seq: 1, kind: 'status', data: { status: 'running' } });
      source.emit({ ...event, seq: 2, kind: 'step', data: { title: '编写页面' } });
      source.emit({ ...event, seq: 3, kind: 'tool', data: { name: 'write_file', summary: '写入页面', ok: true, durationMs: 8 } });
    });
    expect(host.textContent).toContain('运行中');
    expect(host.textContent).toContain('编写页面');
    const tool = host.querySelector('details');
    expect(tool?.querySelector('summary')?.textContent).toContain('写入页面');
    expect(tool?.querySelector('.detail')?.textContent).toContain('write_file');
    expect(tool?.open).toBe(false);
    await act(async () => {
      source.emit({ ...event, seq: 4, kind: 'done', data: { status: 'done', url: 'https://files.example.test/site/' } });
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('已完成');
    expect(host.querySelector('a[target="_blank"]')).toHaveProperty('href', 'https://files.example.test/site/');
    expect(host.querySelector('iframe')?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(source.close).toHaveBeenCalled();
    await click('收起产物预览');
    expect(host.querySelector('iframe')).toBeNull();
    await click('展开产物预览');
    expect(host.querySelector('iframe')).not.toBeNull();
  });

  it('运行中停止后等待 worker 终态，并用原生控件预览完成的视频', async () => {
    const running: Task = { ...task, status: 'running' };
    const video: Task = { ...task, id: 'video-task', type: 'video', status: 'done', url: 'https://files.example.test/clip.mp4' };
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: first, messages: [message], tasks: [running, video] });
    const cancel = vi.spyOn(api, 'cancelTask').mockResolvedValue({ task: running });
    await render('/app?conversation=one');
    expect(host.querySelector('video')).toBeNull();
    await click('预览');
    expect(host.querySelector('video')?.controls).toBe(true);
    expect(host.querySelector('video')?.hasAttribute('poster')).toBe(false);
    expect(host.querySelector('iframe')).toBeNull();
    await click('停止');
    expect(cancel).toHaveBeenCalledWith(task.id);
    expect(button('正在停止…').disabled).toBe(true);
    const source = EventSourceStub.instances[0]!;
    expect(source.close).not.toHaveBeenCalled();
    await act(async () => {
      source.emit({ v: 1, taskId: task.id, ts: createdAt, seq: 1, kind: 'done', data: { status: 'canceled', url: null } });
    });
    expect(host.textContent).toContain('已取消');
    expect(host.textContent).not.toContain('正在停止');
  });

  it('已通过抽帧验收的视频从任务产物根目录加载封面', async () => {
    const video: Task = {
      ...task, type: 'video', status: 'done',
      url: `https://files.example.test/p/${task.id}/output/%E5%AE%A3%E4%BC%A0.mp4?v=1#start`,
    };
    const result: Message = {
      ...message, id: 2, role: 'assistant',
      content: {
        type: 'task_result', taskId: task.id, status: 'done', url: video.url, summary: '已生成视频',
        checks: [{ name: 'verify.video.blank', ok: true }, { name: 'verify.video.static', ok: true }],
      },
    };
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: first, messages: [message, result], tasks: [video] });
    await render('/app?conversation=one');
    await click('预览');
    const player = host.querySelector('video');
    expect(player?.getAttribute('src')).toBe(video.url);
    expect(player?.getAttribute('poster')).toBe(`https://files.example.test/p/${task.id}/poster.jpg`);
  });

  it('一个任务结束触发的刷新不能打断另一个任务的原生重连和尾部回放', async () => {
    const running: Task = { ...task, status: 'running' };
    const other: Task = { ...running, id: 'other-task', type: 'review' };
    const finishedTasks: Task[] = [{ ...running, status: 'done' }, { ...other, status: 'done' }];
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    vi.spyOn(api, 'conversation')
      .mockResolvedValueOnce({ conversation: first, messages: [message], tasks: [running, other] })
      .mockResolvedValue({ conversation: first, messages: [message], tasks: finishedTasks });
    vi.spyOn(api, 'task').mockResolvedValue({ task: other });
    await render('/app?conversation=one');
    const firstSource = EventSourceStub.instances.find((source) => source.url.endsWith('/site-task/events'))!;
    const otherSource = EventSourceStub.instances.find((source) => source.url.endsWith('/other-task/events'))!;
    await act(async () => {
      otherSource.readyState = 0;
      otherSource.onerror?.();
      firstSource.emit({ v: 1, taskId: running.id, ts: createdAt, seq: 1, kind: 'done', data: { status: 'done', url: null } });
    });
    expect(firstSource.close).toHaveBeenCalledOnce();
    expect(otherSource.close).not.toHaveBeenCalled();
    expect(host.querySelector('section[aria-label="代码审查任务进度"] [role="status"]')?.textContent).toBe('已完成');
    await act(async () => {
      otherSource.readyState = 1;
      otherSource.emit({ v: 1, taskId: other.id, ts: createdAt, seq: 1, kind: 'step', data: { title: '审查未读尾部' } });
      otherSource.emit({ v: 1, taskId: other.id, ts: createdAt, seq: 2, kind: 'done', data: { status: 'done', url: null } });
    });
    expect(otherSource.close).toHaveBeenCalledOnce();
    expect(host.textContent).toContain('审查未读尾部');
    expect(EventSourceStub.instances).toHaveLength(2);
  });

  it('成果卡显示 FinalCheck 验收项；老任务不冒充验收通过', async () => {
    const done: Task = { ...task, status: 'done', url: 'https://files.example.test/site/', startedAt: createdAt, finishedAt: createdAt };
    const old: Task = { ...done, id: 'old-task' };
    const result = (taskId: string, extra: object): Message => ({
      id: taskId === done.id ? 2 : 3, conversationId: first.id, role: 'assistant', taskId, createdAt,
      content: { type: 'task_result', taskId, status: 'done', url: done.url, summary: '好了', ...extra },
    });
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    vi.spyOn(api, 'conversation').mockResolvedValue({
      conversation: first, tasks: [done, old],
      messages: [message, result(done.id, {
        checks: [{ name: 'verify.desktop.console', ok: true, detail: '控制台没有报错' }, { name: 'verify.mobile.overflow', ok: false, detail: '手机宽度下横向溢出 12px' }],
        screenshots: ['https://files.example.test/site-task/__checks/desktop.png', 'javascript:alert(1)'],
      }), result(old.id, {})],
    });
    await render('/app?conversation=one');
    expect(host.textContent).toContain('FinalCheck：1 项需要留意');
    expect(host.textContent).toContain('已上线');
    await click('FinalCheck：1 项需要留意· 2 项检查 · 1 张截图');
    expect(host.textContent).toContain('手机宽度下横向溢出 12px');
    const shots = [...host.querySelectorAll('.shots a')].map((a) => a.getAttribute('href'));
    expect(shots).toEqual(['https://files.example.test/site-task/__checks/desktop.png']);
  });

  it('打开所点 Office 成果的预览图，其他有图的文档可以切换，无图项保留下载', async () => {
    const word: Task = {
      ...task, id: 'word-task', type: 'docx', status: 'done', prompt: '做一份周报',
      url: 'https://files.example.test/word-task/%E5%91%A8%E6%8A%A5.docx',
    };
    const excel: Task = {
      ...task, id: 'excel-task', type: 'xlsx', status: 'done', prompt: '做一个预算表',
      url: 'https://files.example.test/excel-task/%E9%A2%84%E7%AE%97.xlsx',
    };
    const old: Task = { ...word, id: 'old-word-task', url: 'https://files.example.test/old-word-task/history.docx' };
    const wordPreview = 'https://files.example.test/word-task/__checks/preview.png';
    const excelPreview = 'https://files.example.test/excel-task/__checks/preview.png';
    const result = (office: Task, id: number, screenshots: string[]): Message => ({
      id, conversationId: first.id, role: 'assistant', taskId: office.id, createdAt,
      content: { type: 'task_result', taskId: office.id, status: 'done', url: office.url, summary: '已生成', screenshots },
    });
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    vi.spyOn(api, 'conversation').mockResolvedValue({
      conversation: first, tasks: [word, excel, old],
      messages: [result(word, 2, ['javascript:alert(1)', wordPreview]), result(excel, 3, [excelPreview]), result(old, 4, ['javascript:alert(1)'])],
    });

    await render('/app?conversation=one');
    expect(host.querySelectorAll('.wb-office-shot')).toHaveLength(2);
    expect(host.querySelector('.btns a[download="history.docx"]')?.getAttribute('href')).toBe(old.url);
    await click('放大预览：周报.docx');
    const panel = host.querySelector('aside[aria-label="产物预览"]')!;
    expect(panel.getAttribute('aria-hidden')).toBe('false');
    expect(panel.querySelector('.u2')?.textContent).toBe('周报.docx');
    expect(panel.querySelector('img')?.getAttribute('src')).toBe(wordPreview);
    expect(panel.querySelector('a[aria-label="新窗口打开"]')?.getAttribute('href')).toBe(wordPreview);
    expect(panel.querySelector('iframe')).toBeNull();
    const picker = panel.querySelector('select')!;
    expect([...picker.options].map((option) => option.value)).toEqual([word.id, excel.id]);
    await act(async () => panel.querySelector('img')!.dispatchEvent(new Event('error')));
    expect(panel.querySelector('[role="status"]')?.textContent).toBe('预览图无法加载，可下载原文件查看。');
    expect(panel.querySelector('img')).toBeNull();
    expect(panel.querySelector('a[aria-label="新窗口打开"]')).toBeNull();
    expect(host.querySelector('.btns a[download="周报.docx"]')?.getAttribute('href')).toBe(word.url);
    expect(picker.value).toBe(word.id);
    await act(async () => {
      picker.value = excel.id;
      picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(panel.querySelector('.u2')?.textContent).toBe('预算.xlsx');
    expect(panel.querySelector('img')?.getAttribute('src')).toBe(excelPreview);
    expect(panel.querySelector('a[aria-label="新窗口打开"]')?.getAttribute('href')).toBe(excelPreview);
  });

  it.each([true, false])('文档任务结束后按截图元数据决定是否自动打开预览（有图 %s）', async (hasPreview) => {
    const word: Task = { ...task, id: 'word-task', type: 'docx', status: 'running' };
    const done: Task = { ...word, status: 'done', url: 'https://files.example.test/word-task/weekly.docx' };
    const image = 'https://files.example.test/word-task/__checks/preview.png';
    const result: Message = {
      id: 2, conversationId: first.id, role: 'assistant', taskId: word.id, createdAt,
      content: { type: 'task_result', taskId: word.id, status: 'done', url: done.url, summary: '已生成', screenshots: hasPreview ? [image] : [] },
    };
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    const load = vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: first, messages: [], tasks: [word] });
    await render('/app?conversation=one');
    const source = EventSourceStub.instances.find((item) => item.url.endsWith('/word-task/events'))!;
    let settle!: (detail: ConversationDetail) => void;
    load.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    await act(async () => source.emit({ v: 1, taskId: word.id, ts: createdAt, seq: 1, kind: 'done', data: { status: 'done', url: done.url } }));
    const panel = host.querySelector('aside[aria-label="产物预览"]')!;
    expect(panel.getAttribute('aria-hidden')).toBe('true');
    await act(async () => settle({ conversation: first, messages: [result], tasks: [done] }));
    expect(panel.getAttribute('aria-hidden')).toBe(String(!hasPreview));
    expect(panel.querySelector('img')?.getAttribute('src')).toBe(hasPreview ? image : undefined);
  });

  it('点空态的「做网页」打开模板，选模板后显示模板卡和填写项，发送时代入变量且不带类型（模型自己判断）', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [] });
    const create = vi.spyOn(api, 'createConversation').mockResolvedValue({ conversation: { ...first, id: 'n1', title: '帮我做一个咖啡馆的介绍网站。' } });
    const submit = vi.spyOn(api, 'submitMessage').mockResolvedValue({ message, task });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: first, messages: [], tasks: [] });
    await render('/app');
    expect(host.textContent).toContain('有什么可以帮你');
    await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith('做网页'))!.click());
    expect(host.querySelector('[role="dialog"][aria-label="选择模板"]')).not.toBeNull();
    await click('使用模板：街角咖啡馆');
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    const area = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息"]')!;
    // 2.8.0：提示词不再塞进输入框，而是模板卡 + [变量] 输入项
    expect(area.value).toBe('');
    const card = host.querySelector('[role="group"][aria-label="模板「街角咖啡馆」的填写项"]')!;
    expect(card).not.toBeNull();
    const shop = [...card.querySelectorAll('label')].find((label) => label.textContent?.startsWith('店名'))!.querySelector('input')!;
    await fill(shop, '拾光咖啡');
    await type('门头要有暖色灯箱');
    await click('发送');
    expect(create).toHaveBeenCalled();
    expect(submit.mock.calls[0]?.[2]).toBeUndefined();
    const sent = submit.mock.calls[0]?.[1] as string;
    expect(sent).toContain('咖啡馆');
    expect(sent).toContain('拾光咖啡');
    expect(sent).not.toContain('[店名]');
    expect(sent).toContain('补充要求：门头要有暖色灯箱');
    // 没填的变量保留方括号，并提示模型合理设定
    expect(sent).toContain('[地址]');
    expect(sent).toContain('请结合上下文合理设定');
    expect(host.querySelector('.wb-tdraft')).toBeNull();
  });

  it('助手的普通回复按 Markdown 渲染并转义 HTML', async () => {
    const reply: Message = { id: 9, conversationId: first.id, role: 'assistant', taskId: null, createdAt, content: { type: 'text', text: ['你好！**可以**帮你：', '', '- 聊天', '- 做网页 <img src=x onerror=alert(1)>'].join('\n') } };
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: first, messages: [{ ...message, taskId: null }, reply], tasks: [] });
    await render('/app?conversation=one');
    const section = host.querySelector('section[aria-label="助手回复"]')!;
    expect(section.querySelector('strong')?.textContent).toBe('可以');
    expect(section.querySelectorAll('li')).toHaveLength(2);
    expect(section.querySelector('img')).toBeNull();
  });

  it('历史回复带思考快照时，刷新后仍显示 Thought 行', async () => {
    const reply: Message = { id: 9, conversationId: first.id, role: 'assistant', taskId: null, createdAt, content: { type: 'text', text: '答案', thought: { ms: 2400, text: '先想清楚再答' } } };
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: first, messages: [{ ...message, taskId: null }, reply], tasks: [] });
    await render('/app?conversation=one');
    const row = host.querySelector('.wb-turn-thought')!;
    expect(row.textContent).toContain('Thought');
    expect(row.textContent).toContain('2.4s');
    expect(row.querySelector('.detail')?.textContent).toBe('先想清楚再答');
  });

  it('先说话再干活：模型宣布动手的那句话排在任务时间线前面', async () => {
    const announce: Message = { id: 2, conversationId: first.id, role: 'assistant', taskId: null, createdAt, content: { type: 'text', text: '我先帮你做一版。' } };
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation: first, messages: [message, announce], tasks: [task] });
    await render('/app?conversation=one');
    const reply = host.querySelector('section[aria-label="助手回复"]')!;
    const region = host.querySelector('section[aria-label$="任务进度"]')!;
    expect(reply.textContent).toContain('我先帮你做一版');
    expect(region).not.toBeNull();
    expect(reply.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('刷新后按详情里的 activeTurnId 接上正在跑的回合，回放 text/done 后收尾', async () => {
    const active = '01jf3k8m2q7v9w0x4y5z6a7b8e';
    const userMessage: Message = { id: 11, conversationId: first.id, role: 'user', taskId: null, createdAt, content: { type: 'text', text: '在吗' } };
    const reply: Message = { id: 12, conversationId: first.id, role: 'assistant', taskId: null, createdAt, content: { type: 'text', text: '在的，慢慢说。' } };
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    const load = vi.spyOn(api, 'conversation').mockResolvedValue({
      conversation: first, messages: [userMessage], tasks: [], activeTurnId: active,
    });

    await render('/app?conversation=one');
    const source = EventSourceStub.instances.find((item) => item.url.includes(`/api/turns/${active}/events`));
    expect(source?.url).toContain('conversationId=one');
    expect(host.querySelector('[aria-label="正在回复"]')).not.toBeNull();
    // 只订阅这一个回合（不会因为 detail + 内存指针各来一次而重复订阅）
    expect(EventSourceStub.instances.filter((item) => item.url.includes('/api/turns/'))).toHaveLength(1);

    // 回放已发生的事件：text 拼接，done 收尾；收尾后的刷新里 activeTurnId 已经清掉
    load.mockResolvedValue({ conversation: first, messages: [userMessage, reply], tasks: [], activeTurnId: null });
    const base = { v: 1, turnId: active, ts: createdAt };
    await act(async () => {
      source!.emit({ ...base, seq: 1, kind: 'text', data: { delta: '在的，' } });
      source!.emit({ ...base, seq: 2, kind: 'text', data: { delta: '慢慢说。' } });
      source!.emit({ ...base, seq: 3, kind: 'done', data: { status: 'done', taskId: null } });
    });
    expect(source!.close).toHaveBeenCalled();
    expect(host.querySelector('[aria-label="正在回复"]')).toBeNull();
    // 落库的助手消息只显示一次（流式文本没有残留成第二条）
    expect(host.textContent?.match(/在的，慢慢说。/g)).toHaveLength(1);
    // done 之后刷新拿到的 activeTurnId 是 null → 不会再开一个 turn 订阅
    expect(EventSourceStub.instances.filter((item) => item.url.includes('/api/turns/'))).toHaveLength(1);
  });

  it('聊天工具 SSE 只更新最新一行，可展开且完成后保留过程', async () => {
    const turnId = 'turn-tools';
    const userMessage: Message = { id: 21, conversationId: first.id, role: 'user', taskId: null, createdAt, content: { type: 'text', text: '查一下最新声明' } };
    const base = { v: 1, turnId, ts: createdAt } as const;
    const tool = (seq: number, name: string, target: string): TurnToolEvent => ({
      ...base, seq, kind: 'tool', data: { name, summary: `${name} ${target}`, target, ok: true, durationMs: 120 },
    });
    const search = tool(2, 'web_search', '联合声明');
    const fetch = tool(4, 'web_fetch', 'https://example.test/news/');
    const article = tool(5, 'web_fetch', 'https://example.test/news/announcement');
    const reasoning = '先对照双方官网的新闻列表';
    const reply: Message = {
      id: 22, conversationId: first.id, role: 'assistant', taskId: null, createdAt,
      content: { type: 'text', text: '回复正文', thought: { ms: 80, text: reasoning }, toolEvents: [search, fetch, article] },
    };
    const running = { conversation: first, messages: [userMessage], tasks: [], activeTurnId: turnId };
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first, second] });
    const load = vi.spyOn(api, 'conversation').mockResolvedValue(running);
    const rows = () => [...host.querySelectorAll('.wb-chat-timeline .wb-entries > li')];
    await render('/app?conversation=one');
    const source = EventSourceStub.instances.find((item) => item.url.includes('/api/turns/turn-tools/events'))!;
    await act(async () => source.emit({ ...base, seq: 1, kind: 'thought', data: { ms: 1, text: '正在联网搜索…', live: true, activity: true } }));
    expect(rows()[0]?.textContent).toContain('正在联网搜索…');
    expect(host.querySelector('.wb-chat-timeline [aria-label="正在回复"]')).toBeNull();
    expect(host.querySelector('section[aria-label="助手回复"]')).toBeNull();
    await act(async () => source.emit(search));
    const focused = button('展开工具调用');
    focused.focus();
    await act(async () => {
      source.emit({ ...base, seq: 3, kind: 'thought', data: { ms: 80, text: reasoning, live: false } });
      source.emit({ ...fetch, turnId: 'other-turn', seq: 9 });
      source.emit(fetch);
      source.emit(fetch);
      source.emit(search);
    });
    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.textContent).toContain(fetch.data.target);
    expect(rows()[0]?.hasAttribute('data-flash')).toBe(true);
    expect(document.activeElement).toBe(focused);
    expect(host.querySelector('.wb-chat-timeline')?.textContent).not.toContain('正在联网搜索');
    await click('展开工具调用');
    expect(rows()).toHaveLength(3);
    expect(rows()[0]?.textContent).toContain(reasoning);
    expect(host.querySelector('.wb-chat-timeline-overlay')?.textContent).not.toContain('正在联网搜索');
    const firstRow = rows()[1];
    expect(firstRow?.textContent).toContain(search.data.target);
    await act(async () => source.emit(article));
    expect(rows()).toHaveLength(4);
    expect(rows()[1]).toBe(firstRow);
    await click('收起工具调用');
    expect(rows()).toHaveLength(1);
    await click('展开工具调用');

    load.mockImplementation(async (id) => id === first.id
      ? { conversation: first, messages: [userMessage, reply], tasks: [], activeTurnId: null }
      : { conversation: second, messages: [], tasks: [], activeTurnId: null });
    await act(async () => source.emit({ ...base, seq: 6, kind: 'done', data: { status: 'done', taskId: null } }));
    expect(host.querySelector('.wb-chat-timeline .wb-worked')?.getAttribute('aria-expanded')).toBe('false');
    expect(rows()).toHaveLength(0);
    await click('展开工具调用');
    expect(rows()).toHaveLength(4);
    const switchConversation = async (label: string) => {
      const tab = [...host.querySelectorAll<HTMLButtonElement>('nav button')].find((item) => item.textContent?.startsWith(label));
      expect(tab).toBeDefined();
      await act(async () => tab!.click());
    };
    await switchConversation('项目二');
    expect(host.querySelector('.wb-chat-timeline')).toBeNull();
    await switchConversation('项目一');
    await click('展开工具调用');
    expect(rows()).toHaveLength(4);
  });

  it('详情里没有 activeTurnId 时不订阅任何对话回合', async () => {
    const userMessage: Message = { id: 13, conversationId: first.id, role: 'user', taskId: null, createdAt, content: { type: 'text', text: '在吗' } };
    const reply: Message = { id: 14, conversationId: first.id, role: 'assistant', taskId: null, createdAt, content: { type: 'text', text: '在的。' } };
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [first] });
    vi.spyOn(api, 'conversation').mockResolvedValue({
      conversation: first, messages: [userMessage, reply], tasks: [], activeTurnId: null,
    });
    await render('/app?conversation=one');
    expect(host.textContent).toContain('在的。');
    expect(EventSourceStub.instances.filter((item) => item.url.includes('/api/turns/'))).toHaveLength(0);
  });

  it('内存里的 claimTurn 优先于 detail.activeTurnId，不会订阅服务端记录的另一条回合', async () => {
    const fresh = { ...first, id: 'chat', title: '你好' };
    const userMessage: Message = { id: 15, conversationId: 'chat', role: 'user', taskId: null, createdAt, content: { type: 'text', text: '你好' } };
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [] });
    vi.spyOn(api, 'createConversation').mockResolvedValue({ conversation: fresh });
    vi.spyOn(api, 'submitMessage').mockResolvedValue({ message: userMessage, turn: { id: 'turn-new', conversationId: 'chat' } });
    vi.spyOn(api, 'conversation').mockResolvedValue({
      conversation: fresh, messages: [userMessage], tasks: [], activeTurnId: 'turn-other',
    });

    await render('/app');
    await type('你好');
    await click('发送');
    const turnSources = EventSourceStub.instances.filter((item) => item.url.includes('/api/turns/'));
    expect(turnSources.map((item) => item.url)).toEqual(['/api/turns/turn-new/events?conversationId=chat']);
    expect(EventSourceStub.instances.some((item) => item.url.includes('/api/turns/turn-other/events'))).toBe(false);
  });
});
