import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProgressEvent, Task } from '@fcloud/shared';
import { api, ApiRequestError } from '../api.js';
import { artifactUrl, parseProgressEvent, submissionError, subscribeToProgress, taskView } from './progress.js';

const task: Task = {
  id: 'task-1', conversationId: 'conversation-1', type: 'site', status: 'queued', prompt: '做网站',
  url: null, error: null, attempt: 1, tokensIn: 0, tokensOut: 0, createdAt: '2026-01-01T12:00:00Z',
  startedAt: null, finishedAt: null,
};
const base = { v: 1, taskId: task.id, ts: task.createdAt } as const;
const step: ProgressEvent = { ...base, seq: 1, kind: 'step', data: { title: '编写页面' } };
const done: ProgressEvent = { ...base, seq: 2, kind: 'done', data: { status: 'done', url: 'https://files.example.test/site/' } };

class MockEventSource extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static instances: MockEventSource[] = [];
  readyState = MockEventSource.OPEN;
  onopen?: () => void;
  onerror?: () => void;

  constructor(readonly url: string, readonly options: EventSourceInit) {
    super();
    MockEventSource.instances.push(this);
  }

  close = vi.fn(() => {
    this.readyState = MockEventSource.CLOSED;
  });

  emit(event: ProgressEvent): void {
    this.dispatchEvent(new MessageEvent('progress', { data: JSON.stringify(event), lastEventId: String(event.seq) }));
  }
}

function open() {
  vi.stubGlobal('EventSource', MockEventSource);
  const handlers = { event: vi.fn(), connection: vi.fn(), settled: vi.fn(), unauthorized: vi.fn() };
  const close = subscribeToProgress(task.id, handlers);
  return { close, handlers, source: MockEventSource.instances[0]! };
}

afterEach(() => {
  MockEventSource.instances = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('任务进度连接', () => {
  it('终态查询先返回时仍保留原 EventSource，回放遗漏的进度及 done', async () => {
    vi.useFakeTimers();
    vi.spyOn(api, 'task').mockResolvedValue({ task: { ...task, status: 'done' } });
    const { close, handlers, source } = open();
    expect(source.url).toBe('/api/tasks/task-1/events');
    expect(source.options.withCredentials).toBe(true);
    source.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(step) }));
    expect(handlers.event).not.toHaveBeenCalled();
    source.emit(step);
    source.readyState = MockEventSource.CONNECTING;
    source.onerror?.();
    await vi.advanceTimersByTimeAsync(3500);
    expect(handlers.connection).toHaveBeenLastCalledWith('reconnecting');
    expect(source.close).not.toHaveBeenCalled();
    expect(MockEventSource.instances).toHaveLength(1);
    source.readyState = MockEventSource.OPEN;
    source.onopen?.();
    const lastStep: ProgressEvent = { ...step, seq: 2, data: { title: '上传产物' } };
    const lastDone = { ...done, seq: 3 };
    source.emit(step);
    source.emit(lastStep);
    source.emit(lastDone);
    await vi.runOnlyPendingTimersAsync();
    expect(handlers.event.mock.calls).toEqual([[step], [lastStep], [lastDone]]);
    expect(handlers.settled).toHaveBeenCalledOnce();
    expect(handlers.settled).toHaveBeenCalledWith(undefined);
    expect(source.close).toHaveBeenCalledOnce();
    expect(handlers.connection).toHaveBeenLastCalledWith('live');
    close();
  });

  it('重连没有收到 done 时在等待期结束后采用任务终态', async () => {
    vi.useFakeTimers();
    const canceled: Task = { ...task, status: 'canceled' };
    vi.spyOn(api, 'task').mockResolvedValue({ task: canceled });
    const { handlers, source } = open();
    source.readyState = MockEventSource.CONNECTING;
    source.onerror?.();
    await Promise.resolve();
    expect(source.close).not.toHaveBeenCalled();
    await vi.runOnlyPendingTimersAsync();
    expect(source.close).toHaveBeenCalledOnce();
    expect(handlers.settled).toHaveBeenCalledWith(canceled);
  });

  it('流永久关闭且有持久终态时立即收尾', async () => {
    const canceled: Task = { ...task, status: 'canceled' };
    vi.spyOn(api, 'task').mockResolvedValue({ task: canceled });
    const { handlers, source } = open();
    source.readyState = MockEventSource.CLOSED;
    source.onerror?.();
    await Promise.resolve();
    expect(source.close).toHaveBeenCalledOnce();
    expect(handlers.settled).toHaveBeenCalledWith(canceled);
  });

  it('浏览器永久关闭流时重建，并忽略重建前已显示的序号', async () => {
    vi.useFakeTimers();
    vi.spyOn(api, 'task').mockResolvedValue({ task });
    const { close, handlers, source } = open();
    source.emit(step);
    source.readyState = MockEventSource.CLOSED;
    source.onerror?.();
    await vi.advanceTimersByTimeAsync(3500);
    const replacement = MockEventSource.instances[1]!;
    expect(replacement).toBeDefined();
    replacement.emit(step);
    replacement.emit(done);
    expect(handlers.event.mock.calls).toEqual([[step], [done]]);
    close();
  });

  it('切换会话时关闭流并忽略晚到的 SSE 与 GET 响应', async () => {
    let response: ((result: { task: Task }) => void) | undefined;
    const getTask = vi.spyOn(api, 'task').mockImplementation(() => new Promise((resolve) => {
      response = resolve;
    }));
    const { close, handlers, source } = open();
    source.onerror?.();
    close();
    expect(getTask.mock.calls[0]?.[1]?.aborted).toBe(true);
    response?.({ task: { ...task, status: 'done' } });
    source.emit(done);
    await Promise.resolve();
    expect(handlers.event).not.toHaveBeenCalled();
    expect(handlers.settled).not.toHaveBeenCalled();
    expect(source.close).toHaveBeenCalledOnce();
  });
});

describe('任务和产物的显示状态', () => {
  it('fake-progress 已结束时保留终态和链接，即使持久状态仍在排队', () => {
    expect(taskView(task, [step, done])).toEqual({ status: 'done', url: done.data.url });
    expect(taskView({ ...task, status: 'canceled' }, [step, done])).toEqual({ status: 'canceled', url: null });
  });

  it('旧运行帧保留数据库验证态，已观察到当前验证后的新运行帧可以表示重试', () => {
    const snapshot: Task = { ...task, status: 'verifying', startedAt: '2026-01-01T12:01:00Z' };
    const oldVerification: ProgressEvent = {
      ...base, seq: 1, kind: 'status', data: { status: 'verifying' },
    };
    const running: ProgressEvent = {
      ...base, seq: 2, ts: '2026-01-01T12:01:01Z', kind: 'status', data: { status: 'running' },
    };
    const verifying: ProgressEvent = { ...oldVerification, seq: 3, ts: '2026-01-01T12:02:00Z' };
    const retry: ProgressEvent = { ...running, seq: 4, ts: '2026-01-01T12:03:00Z' };
    expect(taskView(snapshot, [oldVerification, running]).status).toBe('verifying');
    expect(taskView(snapshot, [oldVerification, running, verifying, retry]).status).toBe('running');
    expect(taskView({ ...snapshot, status: 'running' }, [oldVerification]).status).toBe('running');
  });

  it('重排队快照忽略旧尝试的验证，接受新运行后的验证和模拟终态', () => {
    const fetchedAt = Date.parse('2026-01-01T12:02:00Z');
    const running: ProgressEvent = {
      ...base, seq: 1, ts: '2026-01-01T12:01:00Z', kind: 'status', data: { status: 'running' },
    };
    const verifying: ProgressEvent = {
      ...base, seq: 2, ts: '2026-01-01T12:01:01Z', kind: 'status', data: { status: 'verifying' },
    };
    const freshVerifying = { ...verifying, seq: 4, ts: '2026-01-01T12:02:02Z' };
    const freshRunning = { ...running, seq: 3, ts: '2026-01-01T12:02:01Z' };
    expect(taskView(task, [running, verifying], fetchedAt).status).toBe('queued');
    expect(taskView(task, [running, verifying, freshVerifying], fetchedAt).status).toBe('queued');
    expect(taskView(task, [running, verifying, freshRunning], fetchedAt).status).toBe('running');
    expect(taskView(task, [running, verifying, freshRunning, freshVerifying], fetchedAt).status).toBe('verifying');
    expect(taskView(task, [running, verifying, { ...done, seq: 3 }], fetchedAt).status).toBe('done');
  });

  it('仅解析当前任务的合法事件并限制产物为绝对 HTTP(S) URL', () => {
    expect(parseProgressEvent(JSON.stringify(step), task.id)).toEqual(step);
    expect(parseProgressEvent(JSON.stringify(step), 'different')).toBeNull();
    expect(parseProgressEvent(JSON.stringify({ ...step, data: {} }), task.id)).toBeNull();
    expect(artifactUrl('https://files.example.test/')).toBe('https://files.example.test/');
    expect(artifactUrl('http://files.example.test/site')).toBe('http://files.example.test/site');
    expect(artifactUrl('javascript:alert(1)')).toBeNull();
    expect(artifactUrl('data:text/html,test')).toBeNull();
    expect(artifactUrl('//files.example.test/')).toBeNull();
  });

  it('分别显示并发上限和提交频率提示', () => {
    expect(submissionError(new ApiRequestError('TOO_MANY_RUNNING', '进行中的任务过多', 429))).toContain('同时最多 2 个任务');
    expect(submissionError(new ApiRequestError('RATE_LIMITED', '发送消息过于频繁', 429))).toContain('提交太频繁');
  });
});
