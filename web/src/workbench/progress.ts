import { readLang } from '../i18n.js';
import { ARTIFACT_KINDS, LIMITS, TASK_STATUSES, isTerminal } from '@fcloud/shared';
import type { ProgressEvent, Task, TurnToolEvent } from '@fcloud/shared';
import { api, ApiRequestError } from '../api.js';
import { translate, type Lang } from '../i18n.js';

export type ProgressConnection = 'live' | 'reconnecting' | 'unavailable';

export function parseProgressEvent(value: string, taskId: string): ProgressEvent | null {
  try {
    const event = JSON.parse(value) as ProgressEvent | null;
    if (event?.v !== 1 || event.taskId !== taskId || !Number.isSafeInteger(event.seq) || event.seq < 1 ||
        typeof event.ts !== 'string' || !event.data || typeof event.data !== 'object') return null;

    switch (event.kind) {
      case 'status':
        return TASK_STATUSES.includes(event.data.status) ? event : null;
      case 'done':
        return isTerminal(event.data.status) && isNullableUrl(event.data.url) ? event : null;
      case 'step':
        return typeof event.data.title === 'string' ? event : null;
      case 'tool':
        return typeof event.data.name === 'string' && typeof event.data.summary === 'string' &&
          typeof event.data.ok === 'boolean' && Number.isFinite(event.data.durationMs) ? event : null;
      case 'log':
        return typeof event.data.text === 'string' ? event : null;
      case 'thought':
        return typeof event.data.text === 'string' && Number.isFinite(event.data.ms) &&
          (event.data.live === undefined || typeof event.data.live === 'boolean') ? event : null;
      case 'error':
        return typeof event.data.message === 'string' ? event : null;
      case 'artifact':
        return ARTIFACT_KINDS.includes(event.data.kind) && isNullableUrl(event.data.url) ? event : null;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function isNullableUrl(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

export function artifactUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

export function submissionError(error: unknown, lang: Lang = 'zh'): string {
  if (error instanceof ApiRequestError) {
    if (error.status === 429 && error.code === 'TOO_MANY_RUNNING') {
      return translate(lang, 'conv.tooManyRunning', { n: LIMITS.maxRunningPerUser });
    }
    if (error.status === 429) return translate(lang, 'conv.tooFrequent');
    return error.message;
  }
  return translate(lang, 'conv.sendFailed');
}

export function taskView(task: Task, events: ProgressEvent[], fetchedAt?: number): { status: Task['status']; url: string | null } {
  const done = events.findLast((event) => event.kind === 'done');
  const queuedWithoutStart = task.status === 'queued' && !task.startedAt;
  // Requeue clears startedAt. In that case the conversation snapshot bounds replayed status frames.
  const cutoff = task.startedAt ? Date.parse(task.startedAt)
    : queuedWithoutStart ? Math.max(fetchedAt ?? 0, Date.parse(task.createdAt)) : 0;
  const statuses = events.filter((event): event is Extract<ProgressEvent, { kind: 'status' }> =>
    event.kind === 'status' && Date.parse(event.ts) >= cutoff);
  const latest = statuses.at(-1);
  const sawRunning = statuses.some((event) => event.data.status === 'running');
  let status = task.status;
  if (!isTerminal(status)) {
    if (done) status = done.data.status;
    else if (latest && (!queuedWithoutStart || sawRunning || isTerminal(latest.data.status))) {
      // Replaying the running frame must not roll back a snapshot already in verification.
      // A later running frame can belong to a retry, once this attempt's verifying frame was seen.
      const retryStarted = status === 'verifying' && latest.data.status === 'running' &&
        statuses.some((event) => event.data.status === 'verifying' && event.seq < latest.seq);
      if (TASK_STATUSES.indexOf(latest.data.status) >= TASK_STATUSES.indexOf(status) || retryStarted) {
        status = latest.data.status;
      }
    }
  }
  const wantedKind = task.type === 'video' ? 'video' : task.type === 'slides' ? 'pptx' : 'site';
  const artifact = events.filter((event) => event.kind === 'artifact')
    .findLast((event) => event.data.kind === wantedKind);
  return {
    status,
    url: status === 'done'
      ? artifactUrl(task.url) ?? artifactUrl(done?.data.url) ?? artifactUrl(artifact?.data.url)
      : null,
  };
}

interface ProgressHandlers {
  event: (event: ProgressEvent) => void;
  connection: (state: ProgressConnection) => void;
  settled: (task?: Task) => void;
  unauthorized: () => void;
}

const retryDelay = 3500;
const replayGrace = 10_000;

export function subscribeToProgress(taskId: string, handlers: ProgressHandlers): () => void {
  const controller = new AbortController();
  let latestSequence = 0;
  let source: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let terminalSnapshot: Task | undefined;
  let checking = false;

  function close(): void {
    if (controller.signal.aborted) return;
    controller.abort();
    clearTimeout(retry);
    clearTimeout(settleTimer);
    source?.close();
  }

  function settle(task?: Task): void {
    close();
    handlers.settled(task);
  }

  async function reconcile(): Promise<void> {
    if (checking || controller.signal.aborted) return;
    checking = true;
    try {
      const { task } = await api.task(taskId, controller.signal);
      if (controller.signal.aborted) return;
      if (isTerminal(task.status)) {
        terminalSnapshot = task;
        if (source?.readyState === EventSource.CLOSED) {
          settle(task);
        } else {
          // Give the native reconnect time to replay missed steps and final output.
          settleTimer ??= setTimeout(() => settle(terminalSnapshot), replayGrace);
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiRequestError && error.status === 401) {
        close();
        handlers.unauthorized();
      } else if (error instanceof ApiRequestError && error.status === 404) {
        close();
        handlers.connection('unavailable');
      }
    } finally {
      checking = false;
      // Only a permanently closed EventSource needs replacing. CONNECTING keeps Last-Event-ID.
      if (!controller.signal.aborted && source?.readyState === EventSource.CLOSED) {
        retry = setTimeout(connect, retryDelay);
      }
    }
  }

  function connect(): void {
    const current = new EventSource(`/api/tasks/${encodeURIComponent(taskId)}/events`, { withCredentials: true });
    source = current;
    current.addEventListener('progress', (message: MessageEvent<string>) => {
      if (controller.signal.aborted || current !== source) return;
      const event = parseProgressEvent(message.data, taskId);
      if (!event || event.seq <= latestSequence) return;
      latestSequence = event.seq;
      handlers.event(event);
      if (event.kind === 'done') settle();
    });
    current.onopen = () => {
      if (!controller.signal.aborted && current === source) handlers.connection('live');
    };
    current.onerror = () => {
      if (controller.signal.aborted || current !== source) return;
      handlers.connection('reconnecting');
      if (current.readyState === EventSource.CLOSED && terminalSnapshot) settle(terminalSnapshot);
      else void reconcile();
    };
  }

  connect();
  return close;
}

// ---------- 对话回合（#43，CONTRACTS §5.1） ----------
export interface TurnHandlers {
  /** 新增的一小段文本（按 seq 去重、按序到达）。 */
  delta: (text: string) => void;
  /** 思考链（#51）：live=true 是进行中的快照（只带结尾一段），否则是结束时的完整快照。 */
  thought?: (data: { ms: number; text: string; live: boolean; ts: string; activity?: true }) => void;
  tool?: (event: TurnToolEvent) => void;
  /** 回合结束：taskId 非 null 说明模型决定动手、任务已建好。 */
  done: (result: { status: 'done' | 'failed'; taskId: string | null; error?: string }) => void;
}

/** 回合超过这么久还没收到 done，就当它结束了（api 重启等情况下不让界面一直转圈）。
 *  真正的超时由 api 的静默看门狗（默认 180s 无数据）发 failed done；这里只做 10 分钟的兜底，
 *  不能比它短，否则长提示词的正常回合会被前端先关掉。 */
const turnDeadline = 10 * 60_000;

export function subscribeToTurn(turnId: string, conversationId: string, handlers: TurnHandlers): () => void {
  let latestSequence = 0;
  let finished = false;
  let failures = 0;
  const source = new EventSource(
    `/api/turns/${encodeURIComponent(turnId)}/events?conversationId=${encodeURIComponent(conversationId)}`,
    { withCredentials: true },
  );

  function finish(result: Parameters<TurnHandlers['done']>[0]): void {
    if (finished) return;
    finished = true;
    clearTimeout(deadline);
    source.close();
    handlers.done(result);
  }

  const deadline = setTimeout(() => finish({ status: 'failed', taskId: null, error: readLang() === 'en' ? 'The reply timed out. Please try again.' : '回复超时，请重试。' }), turnDeadline);

  source.addEventListener('progress', (message: MessageEvent<string>) => {
    if (finished) return;
    let event: { v?: unknown; turnId?: unknown; seq?: unknown; ts?: unknown; kind?: unknown; data?: Record<string, unknown> };
    try {
      event = JSON.parse(message.data) as typeof event;
    } catch {
      return;
    }
    if (typeof event.seq !== 'number' || !Number.isSafeInteger(event.seq) || event.seq <= latestSequence || !event.data) return;
    if (event.kind === 'tool') {
      const { name, summary, ok, durationMs, target } = event.data;
      if (event.v !== 1 || event.turnId !== turnId || typeof event.ts !== 'string' ||
          typeof name !== 'string' || typeof summary !== 'string' || typeof ok !== 'boolean' ||
          typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0 ||
          (target !== undefined && typeof target !== 'string')) return;
      latestSequence = event.seq;
      failures = 0;
      handlers.tool?.({
        v: 1, turnId, seq: event.seq, ts: event.ts, kind: 'tool',
        data: { name, summary, ok, durationMs, ...(target !== undefined ? { target } : {}) },
      });
      return;
    }
    latestSequence = event.seq;
    failures = 0;
    if (event.kind === 'text' && typeof event.data.delta === 'string') handlers.delta(event.data.delta);
    if (event.kind === 'thought' && typeof event.data.text === 'string' && typeof event.data.ms === 'number' && Number.isFinite(event.data.ms)) {
      handlers.thought?.({
        ms: event.data.ms, text: event.data.text, live: event.data.live === true,
        ts: typeof event.ts === 'string' ? event.ts : new Date().toISOString(),
        ...(event.data.activity === true ? { activity: true } : {}),
      });
    }
    if (event.kind === 'done') {
      const { status, taskId, error } = event.data;
      finish({
        status: status === 'failed' ? 'failed' : 'done',
        taskId: typeof taskId === 'string' ? taskId : null,
        ...(typeof error === 'string' ? { error } : {}),
      });
    }
  });
  source.onerror = () => {
    if (finished) return;
    // 原生 EventSource 会带 Last-Event-ID 自动重连；连续失败（或已被关闭）就收尾，交给刷新兜底。
    failures += 1;
    if (source.readyState === EventSource.CLOSED || failures >= 5) {
      finish({ status: latestSequence > 0 ? 'done' : 'failed', taskId: null, ...(latestSequence > 0 ? {} : { error: readLang() === 'en' ? 'The reply connection dropped. Please try again.' : '回复连接中断，请重试。' }) });
    }
  };

  return () => {
    finished = true;
    clearTimeout(deadline);
    source.close();
  };
}
