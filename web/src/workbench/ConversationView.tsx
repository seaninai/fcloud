import { localizeServerText } from './server-text.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isOfficeTaskType, isTerminal, normalizeAskUser, RESULT_FILE_KINDS, stripAskQuestion } from '@fcloud/shared';
import type { Message, ProgressEvent, Task, TaskResultFile, TaskType, TurnToolEvent } from '@fcloud/shared';
import { ArrowDown, Menu, PanelRight } from 'lucide-react';
import { api, ApiRequestError, type ChatTurnRef, type ConversationDetail } from '../api.js';
import { uploadDetails, type UploadInfo } from '../upload.js';
import { readLang, useI18n, type MessageKey } from '../i18n.js';
import type { TemplateKind } from './templates.js';
import { AskChoices, AssistantText, AssistantTurn, ChatTurnTimeline, Composer, MemorySources, TurnThought, type ChatThought, EmptyState, isPptxUrl, officePreviewUrl, PreviewPanel, UserBubble, type PreviewItem, type Verification } from './panels.js';
import type { AttachmentSummary, AttachmentView } from './attachments.js';
import { artifactUrl, submissionError, subscribeToProgress, subscribeToTurn, taskView, type ProgressConnection } from './progress.js';

type Submission = Awaited<ReturnType<typeof api.submitMessage>>;
const NO_TURN_TOOLS: TurnToolEvent[] = [];

/** 乐观展示用的附件摘要（Composer 上传完成后带过来，消息落库后改用 metadata）。 */
export type PendingAttachment = AttachmentSummary;

interface ConversationProps {
  id: string;
  title: string;
  onMenu: () => void;
  previewOpen: boolean;
  setPreviewOpen: (open: boolean) => void;
  onActive: (id: string, active: boolean) => void;
  load: (id: string, signal: AbortSignal) => Promise<ConversationDetail>;
  /** 2026-12：第四个参数是附件 uploadIds（先由 Composer 预签名直传，发消息时只带 id）。 */
  submit: (id: string, text: string, taskType?: TaskType, uploadIds?: string[], replaceMessageId?: number) => Promise<Submission>;
  /** 取走新建会话时第一条消息产生的对话回合（#43），没有则 undefined。 */
  claimTurn?: (id: string) => ChatTurnRef | undefined;
  /** issue #82：从「已用记忆」小标里删掉一条记忆（reject 由 MemorySources 显示提示）。 */
  onDeleteMemory?: (id: number) => Promise<void>;
  onUnauthorized: () => void;
}

interface TaskProgressProps {
  id: string;
  status: Task['status'];
  force: boolean;
  onEvent: (event: ProgressEvent) => void;
  onConnection: (id: string, state: ProgressConnection) => void;
  onSettled: (task?: Task) => void;
  onUnauthorized: () => void;
}

function TaskProgress({ id, status, force, onEvent, onConnection, onSettled, onUnauthorized }: TaskProgressProps): null {
  // 另一个任务的刷新可能先把状态更新成终态，而这条流还没回放完最后几个事件。
  // force：用户展开已结束任务的过程时，订阅一次以回放 Redis 里的进度日志。
  const [subscribe] = useState(() => force || !isTerminal(status));
  useEffect(() => subscribe ? subscribeToProgress(id, {
    event: onEvent,
    connection: (state) => onConnection(id, state),
    settled: onSettled,
    unauthorized: onUnauthorized,
  }) : undefined, [id, onEvent, onConnection, onSettled, onUnauthorized, subscribe]);
  return null;
}

/** 3.15.3：编辑取代后，本地也删掉被替换的那条消息及之后的消息，以及只挂在它们上面的任务。 */
export function dropFrom(detail: ConversationDetail, fromId: number): ConversationDetail {
  const messages = detail.messages.filter((message) => message.id < fromId);
  const kept = new Set(messages.map((message) => message.taskId).filter(Boolean));
  const removed = new Set(detail.messages.filter((message) => message.id >= fromId).map((message) => message.taskId).filter(Boolean));
  return { ...detail, messages, tasks: detail.tasks.filter((task) => kept.has(task.id) || !removed.has(task.id)) };
}

function mergeDetail(current: ConversationDetail | null, incoming: ConversationDetail): ConversationDetail {
  if (!current) return incoming;
  const messages = new Map(current.messages.map((message) => [message.id, message]));
  const tasks = new Map(current.tasks.map((task) => [task.id, task]));
  for (const message of incoming.messages) messages.set(message.id, message);
  for (const task of incoming.tasks) {
    const previous = tasks.get(task.id);
    if (!previous || !isTerminal(previous.status) || isTerminal(task.status)) tasks.set(task.id, task);
  }
  return {
    conversation: incoming.conversation,
    messages: [...messages.values()].sort((left, right) => left.id - right.id),
    tasks: [...tasks.values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id)),
    fetchedAt: current.fetchedAt ?? incoming.fetchedAt,
  };
}

const textOf = (message: Message, t: (key: MessageKey, vars?: Record<string, string | number>) => string): string => message.content.type === 'text' ? message.content.text
  : message.content.type === 'task_result' ? message.content.summary
  : t('conv.attachments', { n: message.content.uploadIds.length });

const EMPTY: ProgressEvent[] = [];

export function ConversationView(props: ConversationProps): React.JSX.Element {
  const { id, title, onMenu, previewOpen, setPreviewOpen, onActive, load, submit, claimTurn, onDeleteMemory, onUnauthorized } = props;
  const { lang, t } = useI18n();
  // SSE / load 的回调要保持稳定：语言切换时用 ref 取最新文案，而不是重建订阅
  const tRef = useRef(t);
  tRef.current = t;
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [loadError, setLoadError] = useState<string>();
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [events, setEvents] = useState<Record<string, ProgressEvent[]>>({});
  const [connections, setConnections] = useState<Record<string, ProgressConnection>>({});
  const [cancelErrors, setCancelErrors] = useState<Record<string, string>>({});
  const [stopping, setStopping] = useState<string[]>([]);
  const [canceledLocally, setCanceledLocally] = useState<string[]>([]);
  const [replay, setReplay] = useState<string[]>([]);
  const [pending, setPending] = useState<{ text: string; attachments: PendingAttachment[] } | null>(null);
  const [replacingFrom, setReplacingFrom] = useState<number>();
  // 附件元数据（2026-12）：消息内容里只有 uploadIds，文件名 / 大小 / 预签名 URL 按 id 批量取，
  // 取到后缓存；'error' 表示这条 id 取不到（只在显示上降级，不影响发消息）。
  const [uploadInfo, setUploadInfo] = useState<Record<string, UploadInfo | 'error'>>({});
  const [sendError, setSendError] = useState<string>();
  const [previewId, setPreviewId] = useState<string>();
  // 3.13 多文件：右侧面板当前预览的是哪个文件（按任务记，切换任务不串）
  const [previewFiles, setPreviewFiles] = useState<Record<string, string>>({});
  const [pickerRequest, setPickerRequest] = useState<{ kind: TemplateKind; n: number }>();
  const [showJump, setShowJump] = useState(false);
  // 正在流式回复的对话回合（#43）：text 是已收到的增量拼接
  const [turn, setTurn] = useState<{
    id: string; text: string; thought?: ChatThought; activity?: ChatThought; toolEvents?: TurnToolEvent[]; finishedAt?: string;
  } | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  const sendingRef = useRef(false);
  const stoppingRef = useRef(new Set<string>());
  const viewport = useRef<HTMLDivElement>(null);
  const pinnedToBottom = useRef(true);

  const handleError = useCallback((error: unknown, fallbackKey: MessageKey): string => {
    if (error instanceof ApiRequestError && error.status === 401) onUnauthorized();
    return error instanceof ApiRequestError ? error.message : tRef.current(fallbackKey);
  }, [onUnauthorized]);

  const refresh = useCallback(async (signal: AbortSignal): Promise<ConversationDetail> => {
    const next = await load(id, signal);
    if (!signal.aborted) setDetail((current) => mergeDetail(current, next));
    return next;
  }, [id, load]);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    setLoadError(undefined);
    void refresh(controller.signal).then((loaded) => {
      if (controller.signal.aborted) return;
      // 新建会话的第一条消息若走了对话回合，载入后接着订阅它的流式回复（优先级最高：
      // 这条 turn 就是本次提交产生的，detail 里的 activeTurnId 正常情况下也是它）。
      const first = claimTurn?.(id);
      if (first) {
        setTurn((current) => current?.id === first.id ? current : { id: first.id, text: '' });
        return;
      }
      // 刷新续接：turnId 原本只存在内存 Map 里，刷新后就丢了；服务端把仍在跑的回合
      // 记在 activeTurnId 里，这里接上它。SSE 会从 Redis 回放已发生的 text/thought，
      // 如果回合其实已经结束，回放里的 done 会直接收尾并刷新会话。
      // 已有 turn 时不覆盖，也不会对同一个 turn 重复订阅（turnId 不变 → effect 不重跑）。
      const activeTurnId = loaded.activeTurnId;
      if (activeTurnId) setTurn((current) => current ?? { id: activeTurnId, text: '' });
    }, (error: unknown) => {
      if (!controller.signal.aborted) setLoadError(handleError(error, 'conv.loadFailed'));
    });
    return () => controller.abort();
  }, [claimTurn, handleError, id, loadAttempt, refresh]);

  // 附件 metadata：把 detail 里所有 uploads 消息的 id 汇总，一次性批量取（上限 8 个/消息，50 个/请求）。
  // requested 去重：语言切换 / SSE 刷新导致的重渲染不会重复请求。
  const requestedUploads = useRef(new Set<string>());
  const uploadIds = useMemo(() => {
    const ids = new Set<string>();
    for (const message of detail?.messages ?? []) {
      if (message.content.type === 'uploads') for (const id of message.content.uploadIds) ids.add(id);
    }
    return [...ids].join(',');
  }, [detail]);
  useEffect(() => {
    const ids = uploadIds ? uploadIds.split(',') : [];
    const missing = ids.filter((uploadId) => !requestedUploads.current.has(uploadId));
    if (!missing.length) return;
    for (const uploadId of missing) requestedUploads.current.add(uploadId);
    let alive = true;
    uploadDetails(missing).then((list) => {
      if (!alive) return;
      setUploadInfo((current) => {
        const next = { ...current };
        for (const info of list) next[info.uploadId] = info;
        // 请求成功但 id 不在返回里：别人的 / 已删除的 / 不存在的，统一降级
        for (const uploadId of missing) if (!list.some((info) => info.uploadId === uploadId)) next[uploadId] = 'error';
        return next;
      });
    }, (error: unknown) => {
      if (!alive) return;
      if (error instanceof ApiRequestError && error.status === 401) onUnauthorized();
      setUploadInfo((current) => {
        const next = { ...current };
        for (const uploadId of missing) next[uploadId] = 'error';
        return next;
      });
    });
    return () => { alive = false; };
  }, [onUnauthorized, uploadIds]);

  // 只有用户本来就在底部附近，新内容才把视图带到底；往上翻历史时显示「↓」按钮。
  useEffect(() => {
    const node = viewport.current;
    if (!node) return;
    if (pinnedToBottom.current) node.scrollTop = node.scrollHeight;
    else setShowJump(true);
  }, [detail, events, pending, turn]);

  const onEvent = useCallback((event: ProgressEvent) => {
    setEvents((current) => {
      const list = current[event.taskId] ?? [];
      if (list.some((item) => item.seq === event.seq)) return current;
      return { ...current, [event.taskId]: [...list, event] };
    });
  }, []);

  const onConnection = useCallback((taskId: string, next: ProgressConnection) => {
    setConnections((current) => current[taskId] === next ? current : { ...current, [taskId]: next });
  }, []);

  const updateTask = useCallback((task: Task) => {
    setDetail((current) => current && mergeDetail(current, { conversation: current.conversation, messages: [], tasks: [task] }));
  }, []);

  const onSettled = useCallback((task?: Task) => {
    if (task) updateTask(task);
    const signal = lifetime.current?.signal;
    if (signal && !signal.aborted) void refresh(signal).catch((error: unknown) => {
      if (!signal.aborted) handleError(error, 'conv.syncTask');
    });
  }, [handleError, refresh, updateTask]);

  const send = useCallback(async (text: string, options?: { uploadIds?: string[]; files?: PendingAttachment[]; replaceMessageId?: number }): Promise<boolean> => {
    const signal = lifetime.current?.signal;
    if (!detail || sendingRef.current || !signal || signal.aborted) return false;
    sendingRef.current = true;
    setSendError(undefined);
    pinnedToBottom.current = true;
    // 乐观更新：消息立刻出现（附件先用本地摘要，落库后由 metadata 接管）
    setPending({ text, attachments: options?.files ?? [] });
    // 3.15.3 编辑取代：发出去的同时先把旧的那一轮藏起来，成功后从本地数据里删掉
    const replaceFrom = options?.replaceMessageId;
    if (replaceFrom !== undefined) setReplacingFrom(replaceFrom);
    try {
      const result = replaceFrom !== undefined
        ? await submit(id, text, undefined, undefined, replaceFrom)
        : options?.uploadIds?.length
          ? await submit(id, text, undefined, options.uploadIds)
          : await submit(id, text);
      const { message, task, turn: started } = result;
      claimTurn?.(id); // 这条回合由这里直接接管，别让重新挂载时再订阅一次
      if (signal.aborted) return true;
      setDetail((current) => current &&
        mergeDetail(replaceFrom !== undefined ? dropFrom(current, replaceFrom) : current,
          { conversation: current.conversation, messages: [message], tasks: task ? [task] : [] }));
      if (started) setTurn({ id: started.id, text: '' });
      // 附件消息（{type:'uploads'}）是服务端在同一个事务里**另起一条**消息，submit 的返回值里没有；
      // 立刻拉一次会话，让气泡里的缩略图 / 文件名接上，而不是等回合结束才出现。
      if (options?.uploadIds?.length) {
        void refresh(signal).catch(() => undefined);
      }
      return true;
    } catch (error) {
      if (!signal.aborted) {
        handleError(error, 'conv.sendFailed');
        setSendError(submissionError(error, lang));
        if (error instanceof ApiRequestError && error.code === 'TASK_ENQUEUE_FAILED') {
          void refresh(signal).catch(() => undefined);
        }
      }
      return false;
    } finally {
      sendingRef.current = false;
      if (!signal.aborted) { setPending(null); setReplacingFrom(undefined); }
    }
  }, [claimTurn, detail, handleError, id, lang, refresh, submit]);

  // 订阅对话回合的流式回复；结束后刷新会话（拿到落库的助手消息，以及模型建的任务）
  const turnId = turn?.id;
  useEffect(() => {
    if (!turnId) return;
    return subscribeToTurn(turnId, id, {
      delta: (text) => setTurn((current) => current?.id === turnId ? { ...current, text: current.text + text } : current),
      thought: ({ ms, text, live, ts, activity }) => setTurn((current) => {
        if (current?.id !== turnId) return current;
        if (activity) return { ...current, activity: { ms, text, live, since: Date.parse(ts) - ms } };
        // 结束快照之后再来的 live（乱序重放）忽略
        if (live && current.thought && !current.thought.live) return current;
        return { ...current, thought: { ms, text, live, since: current.thought?.since ?? Date.parse(ts) - ms } };
      }),
      tool: (event) => setTurn((current) => current?.id === turnId
        ? { ...current, toolEvents: [...(current.toolEvents ?? []), event] } : current),
      done: (result) => {
        setTurn((current) => current?.id === turnId ? { ...current, finishedAt: new Date().toISOString() } : current);
        if (result.status === 'failed') setSendError(result.error ? localizeServerText(result.error, readLang()) : tRef.current('conv.replyFailed'));
        const signal = lifetime.current?.signal;
        const clear = (): void => setTurn((current) => current?.id === turnId ? null : current);
        if (!signal || signal.aborted) return clear();
        void refresh(signal).catch((error: unknown) => {
          if (!signal.aborted) handleError(error, 'conv.syncReply');
        }).finally(clear);
      },
    });
  }, [handleError, id, refresh, turnId]);

  async function cancel(taskId: string): Promise<void> {
    const signal = lifetime.current?.signal;
    if (stoppingRef.current.has(taskId) || !signal || signal.aborted) return;
    stoppingRef.current.add(taskId);
    setStopping((current) => [...current, taskId]);
    setCancelErrors((current) => ({ ...current, [taskId]: '' }));
    try {
      let task: Task;
      try {
        ({ task } = await api.cancelTask(taskId));
        if (isTerminal(task.status) && !signal.aborted) setCanceledLocally((current) => [...current, taskId]);
      } catch (error) {
        if (signal.aborted || !(error instanceof ApiRequestError) || error.code !== 'TASK_ALREADY_TERMINAL') throw error;
        ({ task } = await api.task(taskId, signal));
      }
      if (signal.aborted) return;
      if (isTerminal(task.status)) onSettled(task);
      else updateTask(task);
    } catch (error) {
      if (!signal.aborted) {
        const message = handleError(error, 'conv.cancelFailed');
        setCancelErrors((current) => ({ ...current, [taskId]: message }));
        setStopping((current) => current.filter((value) => value !== taskId));
      }
      stoppingRef.current.delete(taskId);
    }
  }

  const views = useMemo(() => (detail?.tasks ?? []).map((task) => ({
    task, ...taskView(task, events[task.id] ?? EMPTY, detail?.fetchedAt),
  })), [detail, events]);
  const viewMap = new Map(views.map((view) => [view.task.id, view]));
  const summaries = new Map<string, string>();
  const verifications = new Map<string, Verification>();
  const doneResultIds = new Set<string>();
  for (const message of detail?.messages ?? []) {
    if (message.content.type !== 'task_result') continue;
    if (message.content.summary) summaries.set(message.content.taskId, message.content.summary);
    // checks / screenshots 由 worker #40 写入；老任务没有，字段按可选读
    const extra = message.content as { checks?: unknown; screenshots?: unknown; files?: unknown };
    const checks = Array.isArray(extra.checks) ? extra.checks.filter((c): c is Verification['checks'][number] =>
      Boolean(c) && typeof (c as { name?: unknown }).name === 'string' && typeof (c as { ok?: unknown }).ok === 'boolean') : [];
    const screenshots = Array.isArray(extra.screenshots)
      ? extra.screenshots.map((u) => typeof u === 'string' ? artifactUrl(u) : null).filter((u): u is string => Boolean(u)) : [];
    const files: TaskResultFile[] = Array.isArray(extra.files)
      ? extra.files.flatMap((raw): TaskResultFile[] => {
          if (!raw || typeof raw !== 'object') return [];
          const file = raw as { kind?: unknown; name?: unknown; url?: unknown; preview?: unknown; size?: unknown };
          if (!(RESULT_FILE_KINDS as readonly unknown[]).includes(file.kind)) return [];
          if (typeof file.name !== 'string' || typeof file.url !== 'string') return [];
          const url = artifactUrl(file.url);
          if (!url) return [];
          const preview = typeof file.preview === 'string' ? artifactUrl(file.preview) : null;
          const pdf = typeof (file as { pdf?: unknown }).pdf === 'string' ? artifactUrl((file as { pdf: string }).pdf) : null;
          return [{
            kind: file.kind as TaskResultFile['kind'],
            name: file.name,
            url,
            ...(preview ? { preview } : {}),
            ...(pdf ? { pdf } : {}),
            ...(typeof file.size === 'number' ? { size: file.size } : {}),
          }];
        })
      : [];
    if (checks.length || screenshots.length || files.length) verifications.set(message.content.taskId, { checks, screenshots, ...(files.length ? { files } : {}) });
    const view = viewMap.get(message.content.taskId);
    if (message.content.status === 'done') doneResultIds.add(message.content.taskId);
    const url = message.content.status === 'done' ? artifactUrl(message.content.url) : null;
    if (view && url && !view.url) view.url = url;
  }
  const previewItems = views.flatMap<PreviewItem>(({ task, url }) => {
    if (!url) return [];
    const verification = verifications.get(task.id);
    const imageUrl = officePreviewUrl(task.type, verification);
    // 文件型任务（office / 新 slides）必须等验收截图；老 slides 任务（目录 URL）保留 iframe 回退。
    if (isOfficeTaskType(task.type) && !imageUrl) return [];
    if (task.type === 'slides' && (verification?.files?.length || isPptxUrl(url)) && !imageUrl) return [];
    let posterUrl: string | undefined;
    if (task.type === 'video' && ['verify.video.blank', 'verify.video.static'].every((name) =>
      verification?.checks.some((check) => check.name === name && check.ok))) {
      const poster = new URL(url);
      const parts = poster.pathname.split('/');
      const taskStart = parts.indexOf(task.id);
      if (taskStart !== -1) {
        poster.pathname = [...parts.slice(0, taskStart + 1), 'poster.jpg'].join('/');
        poster.search = '';
        poster.hash = '';
        posterUrl = poster.href;
      }
    }
    return [{ id: task.id, type: task.type, url, title: task.prompt.slice(0, 40), imageUrl, posterUrl, ...(verification?.files?.length ? { files: verification.files } : {}) }];
  });
  const selectedPreview = previewItems.find((item) => item.id === previewId) ?? previewItems.at(-1);
  const activeView = [...views].reverse().find((view) => !isTerminal(view.status) && !canceledLocally.includes(view.task.id));

  useEffect(() => { onActive(id, Boolean(activeView)); }, [activeView, id, onActive]);

  // 和桌面端一样：本次打开期间跑完的任务，产物出来时自动在右侧预览（手机上不自动弹底部面板）
  const watching = useRef(new Set<string>());
  useEffect(() => {
    for (const view of views) {
      if (!isTerminal(view.status)) { watching.current.add(view.task.id); continue; }
      // done 事件可能比 task_result 消息先到：Office 和新 slides 都等验收元数据同步后再判断。
      if (view.status === 'done' && (isOfficeTaskType(view.task.type) || view.task.type === 'slides') && !doneResultIds.has(view.task.id)) continue;
      if (!watching.current.delete(view.task.id) || view.status !== 'done' || !previewItems.some((item) => item.id === view.task.id)) continue;
      if (window.matchMedia?.('(min-width: 821px)').matches) {
        setPreviewId(view.task.id);
        setPreviewOpen(true);
      }
    }
  });

  const onPreview = useCallback((taskId: string, file?: string) => {
    setPreviewId(taskId);
    if (file) setPreviewFiles((current) => ({ ...current, [taskId]: file }));
    setPreviewOpen(true);
  }, [setPreviewOpen]);
  const onReplay = useCallback((taskId: string) => {
    setReplay((current) => current.includes(taskId) ? current : [...current, taskId]);
  }, []);

  // 每个任务挂在它的第一条用户消息后面
  const taskOfMessage = new Map<number, string>();
  const seenTasks = new Set<string>();
  for (const message of detail?.messages ?? []) {
    if (message.taskId && message.role === 'user' && !seenTasks.has(message.taskId)) {
      taskOfMessage.set(message.id, message.taskId);
      seenTasks.add(message.taskId);
    }
  }

  // 附件消息（{type:'uploads'}）是紧跟在用户文字消息后面的独立记录（api 口径，见 CONTRACTS §6）。
  // 渲染时把它并回上一条用户气泡，不单独出现一条「附件 · N 个文件」的怪消息。
  const uploadsOfMessage = new Map<number, string[]>();
  const consumedUploadMessages = new Set<number>();
  {
    const messages = detail?.messages ?? [];
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i]!;
      if (message.role !== 'user' || message.content.type !== 'text') continue;
      const ids: string[] = [];
      let next = i + 1;
      while (next < messages.length) {
        const candidate = messages[next]!;
        if (candidate.role !== 'user' || candidate.content.type !== 'uploads') break;
        ids.push(...candidate.content.uploadIds);
        consumedUploadMessages.add(candidate.id);
        next++;
      }
      if (ids.length) uploadsOfMessage.set(message.id, ids);
    }
  }

  /** 把 uploadIds 换成气泡用的附件视图（metadata 没到时只留 id，状态由调用处判断）。 */
  function attachmentView(ids: string[]): { items: AttachmentView[]; status?: 'loading' | 'error' } {
    const items = ids.map((uploadId): AttachmentView => {
      const info = uploadInfo[uploadId];
      return typeof info === 'object' ? info : { uploadId };
    });
    const status = ids.some((uploadId) => uploadInfo[uploadId] === undefined) ? 'loading'
      : ids.some((uploadId) => uploadInfo[uploadId] === 'error') ? 'error'
      : undefined;
    return { items, ...(status ? { status } : {}) };
  }

  function renderTurn(taskId: string): React.JSX.Element | null {
    const view = viewMap.get(taskId);
    if (!view) return null;
    return (
      <AssistantTurn
        key={`t-${taskId}`} task={view.task} status={view.status} url={view.url} events={events[taskId] ?? EMPTY}
        summary={summaries.get(taskId)} verification={verifications.get(taskId)} title={view.task.prompt.slice(0, 40) || title} connection={connections[taskId]}
        stopping={stopping.includes(taskId)} cancelError={cancelErrors[taskId]} onPreview={onPreview} onReplay={onReplay}
      />
    );
  }

  const empty = detail && detail.messages.length === 0 && views.length === 0 && !pending && !turn;

  return (
    <>
      {views.filter(({ task }) => !canceledLocally.includes(task.id) || replay.includes(task.id)).map(({ task }) => (
        <TaskProgress
          key={`${task.id}-${replay.includes(task.id) ? 'r' : 'l'}`} id={task.id} status={task.status} force={replay.includes(task.id)}
          onEvent={onEvent} onConnection={onConnection} onSettled={onSettled} onUnauthorized={onUnauthorized}
        />
      ))}
      <main className="wb-main">
        <header className="wb-hdr">
          <button type="button" className="icon-btn only-m" aria-label={t('wb.openSessions')} onClick={onMenu}><Menu size={18} aria-hidden /></button>
          <h1>{title}</h1>
          {/* 预审第 4 条 (a)：无痕会话在标题栏标出来（会话数据里的 incognito） */}
          {detail?.conversation.incognito && <span className="wb-incog">{t('wb.incognito')}</span>}
          {activeView && <span className="busy">{activeView.status === 'verifying' ? t('conv.busyVerifying') : t('conv.busyRunning')}</span>}
          <span className="sp" />
          <button
            type="button" className="icon-btn" aria-label={previewOpen ? t('preview.close') : t('preview.open')}
            aria-pressed={previewOpen} onClick={() => setPreviewOpen(!previewOpen)}
          >
            <PanelRight size={16} aria-hidden />
          </button>
        </header>
        <div
          ref={viewport} className="wb-scroll"
          onScroll={(event) => {
            const node = event.currentTarget;
            const near = node.scrollHeight - node.clientHeight - node.scrollTop < 120;
            pinnedToBottom.current = near;
            if (near && showJump) setShowJump(false);
          }}
        >
          <div className="wb-thread">
            {!detail ? (
              loadError ? (
                <div className="wb-center">
                  <p className="wb-alert">{loadError}</p>
                  <button type="button" className="btn-ghost" style={{ height: 30, padding: '0 12px', marginTop: 12 }} onClick={() => setLoadAttempt((v) => v + 1)}>{t('common.reload')}</button>
                </div>
              ) : (
                <div role="status" aria-label={t('conv.loading')} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  <div className="wb-sk" style={{ width: '42%', alignSelf: 'flex-end', height: 34, borderRadius: 14 }} />
                  <div className="wb-sk" style={{ width: '28%' }} />
                  <div className="wb-sk" style={{ width: '86%' }} />
                  <div className="wb-sk" style={{ width: '64%' }} />
                </div>
              )
            ) : empty ? (
              <EmptyState onPick={(kind) => setPickerRequest({ kind, n: Date.now() })} />
            ) : (
              <>
                {(() => {
                  // 和桌面端一样「先说话、再干活」：模型宣布要动手的那句话（紧跟在用户消息后的普通回复）
                  // 排在任务时间线前面，所以用户消息挂的任务先压住，遇到下一条用户消息或该任务的结果再放出来。
                  const nodes: React.ReactNode[] = [];
                  let deferred: string | undefined;
                  // 2.9.0：最后一条用户文字消息可编辑重发；最后一条（且是整段对话最后的）助手文字回复可重新生成。
                  // 有回合 / 任务在跑、或刚发出还没落库时都不给，避免并发提交。
                  const busy = Boolean(pending) || Boolean(turn && !turn.finishedAt) || Boolean(activeView);
                  const textMessages = detail.messages.filter((m) => m.content.type === 'text');
                  const lastUser = [...textMessages].reverse().find((m) => m.role === 'user');
                  const lastMessage = textMessages[textMessages.length - 1];
                  const canRegenerate = !busy && !turn && lastUser !== undefined && lastMessage !== undefined
                    && lastMessage.role === 'assistant' && lastMessage.id > lastUser.id && !taskOfMessage.get(lastUser.id);
                  const lastUserText = lastUser ? textOf(lastUser, t) : '';
                  const flush = (): void => {
                    if (deferred) nodes.push(<div key={`turn-${deferred}`} style={{ display: 'contents' }}>{renderTurn(deferred)}</div>);
                    deferred = undefined;
                  };
                  // 3.16：对话回复的计时从用户发消息算起（以前从第一个工具调用算，思考时间全漏了）
                  let userSentAt: string | undefined;
                  for (const message of detail.messages) {
                    if (replacingFrom !== undefined && message.id >= replacingFrom) continue;
                    if (message.role === 'user' && message.content.type === 'uploads') {
                      // 已经并进上一条文字消息了；没并进去的（老数据 / 顺序异常）单独一个气泡
                      if (consumedUploadMessages.has(message.id)) continue;
                      const view = attachmentView(message.content.uploadIds);
                      nodes.push(<UserBubble key={message.id} text="" attachments={view.items} attachmentsStatus={view.status} />);
                      continue;
                    }
                    if (message.role === 'user') {
                      userSentAt = message.createdAt;
                      flush();
                      const ids = uploadsOfMessage.get(message.id);
                      const view = ids ? attachmentView(ids) : undefined;
                      nodes.push(<UserBubble
                        key={message.id} text={textOf(message, t)}
                        {...(!busy && message.id === lastUser?.id ? { onEdit: (next: string) => send(next, { replaceMessageId: message.id }) } : {})}
                        {...(view ? { attachments: view.items, ...(view.status ? { attachmentsStatus: view.status } : {}) } : {})}
                      />);
                      deferred = taskOfMessage.get(message.id);
                      continue;
                    }
                    if (message.content.type === 'task_result') {
                      // task_result 的摘要并进对应的助手回合
                      if (message.content.taskId === deferred) { flush(); continue; }
                      if (seenTasks.has(message.content.taskId)) continue;
                      if (viewMap.has(message.content.taskId)) {
                        seenTasks.add(message.content.taskId);
                        nodes.push(<div key={`turn-${message.content.taskId}`} style={{ display: 'contents' }}>{renderTurn(message.content.taskId)}</div>);
                      }
                      continue;
                    }
                    const text = textOf(message, t);
                    // 对话回合存下的思考快照：刷新后照样显示 Thought 行（和桌面端一样）
                    const saved = message.content.type === 'text' ? message.content.thought : undefined;
                    const tools = message.content.type === 'text' ? message.content.toolEvents : undefined;
                    if (tools && tools.length > 0) {
                      nodes.push(<ChatTurnTimeline key={`tools-${message.id}`} active={false} toolEvents={tools} finishedAt={message.createdAt}
                        {...(userSentAt ? { startedAt: userSentAt } : {})}
                        {...(saved?.text.trim() ? { thought: { ...saved, live: false, since: 0 } } : {})} />);
                    } else if (text && saved && saved.text.trim()) {
                      nodes.push(<TurnThought key={`th-${message.id}`} thought={{ ms: saved.ms, text: saved.text, live: false, since: 0 }} />);
                    }
                    // 3.20：最后一条回复是选择题，且没有东西在跑 → 显示选择题卡片
                    // 3.22：卡片里有问题，正文里同一句就不再显示（旧消息照常显示原文，能看出问过什么）
                    const rawAsk = message.content.type === 'text' ? message.content.ask : undefined;
                    const ask = rawAsk && !busy && message.id === lastMessage?.id ? normalizeAskUser(rawAsk) : null;
                    const shown = ask ? stripAskQuestion(text, ask.question) : text;
                    if (shown) nodes.push(<AssistantText key={message.id} text={shown} {...(canRegenerate && message.id === lastMessage?.id ? { onRegenerate: () => void send(lastUserText) } : {})} />);
                    if (ask) {
                      nodes.push(<AskChoices key={`ask-${message.id}`} question={ask.question} options={ask.options} onPick={(choice) => void send(choice)} />);
                    }
                    // issue #82：这条回复用到了哪些记忆 / 过去的对话（ChatGPT Sources 的做法）
                    const used = message.content.type === 'text' ? message.content.sources : undefined;
                    if (used && used.length > 0) {
                      nodes.push(<MemorySources key={`src-${message.id}`} sources={used} onDelete={onDeleteMemory} />);
                    }
                  }
                  flush();
                  return nodes;
                })()}
                {views.filter(({ task }) => !seenTasks.has(task.id)).map(({ task }) => renderTurn(task.id))}
                {pending && (
                  <UserBubble
                    text={pending.text} pending
                    attachments={pending.attachments.map((file, i) => ({ uploadId: `pending-${i}`, name: file.name, size: file.size, contentType: file.contentType }))}
                  />
                )}
                {turn && (!turn.finishedAt || turn.toolEvents?.length) ? (
                  <ChatTurnTimeline key={turn.id} active={!turn.finishedAt} replying={!turn.text} toolEvents={turn.toolEvents ?? NO_TURN_TOOLS}
                    {...(turn.thought ? { thought: turn.thought } : {})}
                    {...(turn.activity ? { activity: turn.activity } : {})}
                    {...(turn.finishedAt ? { finishedAt: turn.finishedAt } : {})} />
                ) : turn?.thought ? <TurnThought thought={turn.thought} /> : null}
                {turn?.text && (() => {
                  // 刚跑完的回合（回复还挂在 turn 上）也能重新生成：重发最后一条用户文字消息
                  const lastUser = [...detail.messages].reverse().find((m) => m.role === 'user' && m.content.type === 'text');
                  const regen = turn.finishedAt && !pending && !activeView && lastUser ? () => void send(textOf(lastUser, t)) : undefined;
                  return <AssistantText text={turn.text} streaming={!turn.finishedAt} {...(regen ? { onRegenerate: regen } : {})} />;
                })()}
              </>
            )}
          </div>
        </div>
        <div className="wb-dock">
          <button
            type="button" className={`wb-jump ${showJump ? 'show' : ''}`} aria-label={t('conv.jump')} tabIndex={showJump ? 0 : -1}
            onClick={() => { viewport.current?.scrollTo({ top: viewport.current.scrollHeight, behavior: 'smooth' }); setShowJump(false); }}
          >
            <ArrowDown size={14} aria-hidden />
          </button>
          {sendError && <p className="wb-alert wb-send-err" role="alert">{sendError}</p>}
          <Composer
            disabled={!detail || Boolean(turn)} running={Boolean(activeView)} stopping={activeView ? stopping.includes(activeView.task.id) : false}
            onSend={(text, options) => send(text, options)} onStop={() => activeView && void cancel(activeView.task.id)} pickerRequest={pickerRequest}
          />
        </div>
      </main>
      <aside className="wb-preview" aria-label={t('preview.aria')} aria-hidden={!previewOpen}>
        {previewOpen && (
          <PreviewPanel
            items={previewItems} selected={selectedPreview} onSelect={setPreviewId} onClose={() => setPreviewOpen(false)}
            selectedFile={selectedPreview ? previewFiles[selectedPreview.id] : undefined}
            onSelectFile={(name) => { if (selectedPreview) setPreviewFiles((current) => ({ ...current, [selectedPreview.id]: name })); }}
          />
        )}
      </aside>
    </>
  );
}
