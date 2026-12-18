// @fcloud/shared — 与 docs/CONTRACTS.md 一一对应的类型和常量。
// 修改这里必须同时修改 CONTRACTS.md，并在 PR 中说明。

// ---------- 基本枚举 ----------
// docx / xlsx 是 Office 文档类产物（issue #44）：worker 生成真实 .docx / .xlsx，
// 验收阶段解析回读 + LibreOffice 转图预览。与 site / slides 走同一条任务队列。
export const TASK_TYPES = ['site', 'video', 'slides', 'review', 'docx', 'xlsx'] as const;
export type TaskType = (typeof TASK_TYPES)[number];

/** 产出单个 Office 文件的任务类型（不是站点、不是视频）。 */
export const OFFICE_TASK_TYPES = ['docx', 'xlsx'] as const;
export type OfficeTaskType = (typeof OFFICE_TASK_TYPES)[number];
export const isOfficeTaskType = (type: TaskType): type is OfficeTaskType =>
  (OFFICE_TASK_TYPES as readonly string[]).includes(type);

export const TASK_STATUSES = ['queued', 'running', 'verifying', 'done', 'failed', 'canceled'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TERMINAL_STATUSES: readonly TaskStatus[] = ['done', 'failed', 'canceled'];
export const isTerminal = (s: TaskStatus): boolean => TERMINAL_STATUSES.includes(s);

// docx / xlsx / pptx / pdf 是「下载类」产物：URL 直接指向文件本身，不是目录。
// slides 任务是 .pptx + 验收生成的 .pdf 两个文件（2026-12）。
export const ARTIFACT_KINDS = ['site', 'video', 'docx', 'xlsx', 'report', 'src', 'upload', 'screenshot', 'pptx', 'pdf'] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export type UserRole = 'user' | 'admin';
export type MessageRole = 'user' | 'assistant' | 'tool' | 'system';

// ---------- 队列（CONTRACTS §3） ----------
export const QUEUES = {
  tasks: 'fcloud.tasks',
  render: 'fcloud.render',
  retry: 'fcloud.retry',
} as const;

export const QUEUE_OPTIONS = {
  [QUEUES.tasks]: { durable: true },
  [QUEUES.render]: { durable: true },
  [QUEUES.retry]: {
    durable: true,
    arguments: {
      'x-message-ttl': 30_000,
      'x-dead-letter-exchange': '',
      'x-dead-letter-routing-key': QUEUES.tasks,
    },
  },
} as const;

export const MAX_TASK_ATTEMPTS = 3;

/**
 * 队列消息体（CONTRACTS §3）。**唯一**定义在这里：
 * api 用它构造、worker 用它解析（issue #67）。
 *
 * 历史教训：这两边曾经各写一份格式，worker 里还有一份写死的类型清单；
 * #44 加 docx/xlsx 时 worker 那份没改，线上 xlsx 任务被当毒消息 ack 掉、
 * 永远停在 queued（#63）。所以类型与解析都收在这里，别处不要再写第二份。
 */
export interface TaskMessage {
  v: 1;
  taskId: string;
  type: TaskType;
  attempt: number;
  /**
   * 3.15.9：这条是「出错后重试」，且重试前已经把工作区存进检查点。
   * worker 恢复工作区后会告诉 agent「接着上次做」，而不是把半成品当成别人的成果从头重写。
   */
  resume?: true;
  /**
   * 3.15.9：模型熔断（额度 / 鉴权）把任务放回队列的起始时间（epoch 毫秒）。
   * 熔断期间任务反复回队不消耗重试次数；暂停超过上限才判失败，避免永远挂着。
   */
  pausedSince?: number;
}

/** 构造一条任务消息（api 发消息时用；字段顺序固定，便于日志对比）。 */
export function taskMessage(taskId: string, type: TaskType, attempt: number): TaskMessage {
  return { v: 1, taskId, type, attempt };
}

/**
 * 解析任务消息：输入 broker 给的 Buffer（或等价的字符串），
 * 形状不对返回 null（调用方据此判毒消息）。
 *
 * 纯函数：不碰网络、不抛异常、不依赖 Buffer 以外的东西，
 * 所以 api 的集成测试可以直接拿真实队列里的消息喂它（issue #67 的验收方式）。
 */
export function parseTaskMessage(raw: Buffer | string | null | undefined): TaskMessage | null {
  if (raw === null || raw === undefined) return null;
  const text = typeof raw === 'string' ? raw : raw.toString();
  if (text.trim() === '') return null;
  try {
    const obj = JSON.parse(text) as Partial<TaskMessage> | null;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (obj.v !== 1) return null;
    if (typeof obj.taskId !== 'string' || obj.taskId === '') return null;
    // 类型清单只认 TASK_TYPES 一处：新增类型时这里自动跟上
    if (typeof obj.type !== 'string' || !(TASK_TYPES as readonly string[]).includes(obj.type)) return null;
    const attempt = Number(obj.attempt);
    if (!Number.isFinite(attempt) || attempt < 0) return null;
    const out: TaskMessage = { v: 1, taskId: obj.taskId, type: obj.type as TaskType, attempt: Math.trunc(attempt) };
    if (obj.resume === true) out.resume = true;
    const paused = Number(obj.pausedSince);
    if (obj.pausedSince !== undefined && Number.isFinite(paused) && paused > 0) out.pausedSince = Math.trunc(paused);
    return out;
  } catch {
    return null;
  }
}

export const queueForType = (type: TaskType): string =>
  type === 'video' ? QUEUES.render : QUEUES.tasks;

// ---------- Redis（CONTRACTS §4） ----------
export const REDIS_KEYS = {
  authSession: (token: string) => `auth:sess:${token}`,
  progressChannel: (taskId: string) => `progress:${taskId}`,
  progressLog: (taskId: string) => `progress-log:${taskId}`,
  running: (userId: number | string) => `running:${userId}`,
  rateLimitSubmit: (userId: number | string, minute: string) => `rl:submit:${userId}:${minute}`,
  cancel: (taskId: string) => `cancel:${taskId}`,
  /** 全站当日 token 总量（issue #77 之前就有的口径）。 */
  tokensDaily: (yyyymmdd: string) => `tokens:${yyyymmdd}`,
  /**
   * 单个用户当日 token 用量（issue #77）。
   * 带 TTL（到次日 UTC 零点 + 1 小时），跨天自动过期，不需要定时清理。
   */
  tokensDailyPerUser: (yyyymmdd: string, userId: number | string) => `tokens:${yyyymmdd}:u:${userId}`,
  /**
   * 该会话当前正在跑的对话回合（issue #43 刷新续接）。
   * 值 = turnId，TTL `LIMITS.turnActiveTtlSeconds`（崩溃兜底）。回合结束时由 api
   * compare-and-delete（只有值仍是本回合才删），避免旧回合删掉新回合的指针。
   */
  turnActive: (conversationId: string) => `turn-active:${conversationId}`,
} as const;

export const LIMITS = {
  maxRunningPerUser: 2,
  submitsPerMinute: 6,
  sessionTtlSeconds: 7 * 24 * 3600,
  progressLogMax: 500,
  progressLogTtlSeconds: 24 * 3600,
  logTextMax: 2000,
  uploadMaxBytes: 50 * 1024 * 1024,
  /**
   * 一条消息最多带几个附件（2026-12 上传功能；3.14.2 从 8 调到 15）。api 提交时校验，web 输入框按同一个数限制。
   * 放 shared 是为了两边不会各写一个数然后漂移。
   */
  maxUploadsPerMessage: 15,
  /** 一条消息所有附件加起来的大小上限（3.14.2）。单个文件仍是 uploadMaxBytes。 */
  uploadsTotalMaxBytes: 200 * 1024 * 1024,
  /**
   * 一个任务最多交付 / 逐个验收几个文件（3.14.2）。提示词告诉 agent 不超过这个数；
   * 万一超过，多出来的照常给用户下载，但验收报告里会写明「没有逐个验收」。
   */
  maxDeliverableFiles: 8,
  /**
   * `turn-active:<conversationId>` 的 TTL（秒）：2 小时。
   * 正常结束会主动删除；这只是 api 崩溃 / Redis 连接中断时的兜底，
   * 不能让一个僵死的指针永远把刷新后的用户接到旧回合上。
   */
  turnActiveTtlSeconds: 2 * 3600,
  /**
   * 按用户每日 token 计数的键在「次日 UTC 零点」之后还留多久（issue #77）。
   * 留 1 小时是为了让跨天边界附近的请求仍能读到当天的值，而不是零点一到就丢。
   */
  tokensPerUserTtlGraceSeconds: 3600,
} as const;

/**
 * 按用户 token 键的过期时间（unix 秒）：次日 UTC 零点 + 宽限 1 小时（issue #77）。
 * 两个服务都要算同一个值，所以放在 shared 里，避免 api / worker 各写一份漂移。
 */
export function tokensPerUserExpiryEpoch(now: Date = new Date()): number {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0);
  return Math.floor(midnight / 1000) + LIMITS.tokensPerUserTtlGraceSeconds;
}

// ---------- 进度事件（CONTRACTS §5） ----------
export type ProgressEvent =
  | ProgressBase<'status', { status: TaskStatus }>
  | ProgressBase<'step', { title: string }>
  /** target：工具的关键参数（文件路径 / 命令 / 网址），前端据此显示成「Write index.html」这类行；老事件没有。 */
  | ProgressBase<'tool', { name: string; summary: string; ok: boolean; durationMs: number; target?: string }>
  /** 模型思考：live=true 是进行中的快照（只带结尾一小段），否则是一轮结束（耗时 + 截断正文），前端显示成「Thought · Ns」。 */
  | ProgressBase<'thought', { ms: number; text: string; live?: boolean }>
  | ProgressBase<'log', { text: string }>
  | ProgressBase<'artifact', { kind: ArtifactKind; url: string | null }>
  | ProgressBase<'error', { message: string }>
  | ProgressBase<'done', { status: 'done' | 'failed' | 'canceled'; url: string | null }>
  /**
   * 对话回合的流式文本增量（issue #43）。`delta` 是**新增的那一小段**，
   * 前端按顺序拼接即得完整回复。整段结束后 worker/api 会写一条 assistant `text` 消息。
   */
  | ProgressBase<'text', { delta: string }>;

interface ProgressBase<K extends string, D> {
  v: 1;
  taskId: string;
  seq: number;
  ts: string;
  kind: K;
  data: D;
}

/** 对话回合的工具事件沿用任务工具数据，使用独立的 turnId。 */
export type TurnToolEvent = Omit<Extract<ProgressEvent, { kind: 'tool' }>, 'taskId'> & { turnId: string };

// ---------- 消息内容（CONTRACTS §6） ----------

/**
 * 单项验收结果（issue #40）。
 * name 用 verify.* 命名（与进度事件 tool.name 一致），detail 是给人看的一句话。
 */
export interface VerifyCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

/**
 * 一个可直接下载的产物文件（slides：.pptx + 验收生成的 .pdf）。
 * name 是文件名（含扩展名），url 是已经拼好的绝对地址；老任务没有 files 字段。
 *
 * 3.13：docx / xlsx 任务可能一次交付多个文件（例如 3 份实验报告），
 * files 列出 dist 里**全部**可下载文件（kind 为 docx / xlsx / pptx / pdf / csv），
 * 有验收预览图的带 preview；文件 ≥ 2 个时另有一条 kind='zip' 的「全部下载」打包。
 */
export const RESULT_FILE_KINDS = ['pptx', 'pdf', 'docx', 'xlsx', 'csv', 'zip'] as const;
export type TaskResultFileKind = (typeof RESULT_FILE_KINDS)[number];
export interface TaskResultFile {
  kind: TaskResultFileKind;
  name: string;
  url: string;
  /** FinalCheck 渲染的首屏预览图 URL（只有验收过且渲染成功的文件才有）。 */
  preview?: string;
  /**
   * 3.15.0：整份文件导出的 PDF（预览面板翻页看全部内容；最多 60 页）。
   * 3.15.6：slides 挂在 pptx 那条上，指向不带下载头的副本 __checks/slides.pdf（下载仍用 pdf 那条的 url）。
   */
  pdf?: string;
  /** 字节数（可选，前端显示用）。 */
  size?: number;
}

/**
 * 3.20 human-in-the-loop：对话 agent 觉得这件事该由用户决定时，给出一个问题和 2–4 个选项。
 * 3.22：前端显示成一张卡片——问题、竖排选项（标题 + 一行说明）、底部「直接输入回答」；
 * 用户的选择作为下一条普通消息发回。
 */
export interface AskOption {
  label: string;
  /** 一行说明：选了会怎样（3.22 起；3.20 的旧消息没有）。 */
  description?: string;
}
export interface AskUserPrompt {
  question: string;
  options: AskOption[];
}

const oneLine = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '';

/**
 * 校验并规范化 ask_user 的参数：问题非空；选项去空、去重（按标题）、截断，保留 2–4 个。不合法返回 null。
 * 选项可以是字符串（3.20 的旧消息）或 { label, description }。
 */
export function normalizeAskUser(raw: unknown): AskUserPrompt | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { question?: unknown; options?: unknown };
  const question = typeof r.question === 'string' ? r.question.trim().slice(0, 300) : '';
  if (question === '' || !Array.isArray(r.options)) return null;
  const options: AskOption[] = [];
  for (const o of r.options) {
    const obj = o && typeof o === 'object' ? (o as { label?: unknown; description?: unknown }) : null;
    const label = oneLine(obj ? obj.label : o, 60);
    if (label === '' || options.some((x) => x.label === label)) continue;
    const description = obj ? oneLine(obj.description, 120) : '';
    options.push(description ? { label, description } : { label });
    if (options.length === 4) break;
  }
  return options.length >= 2 ? { question, options } : null;
}

/**
 * 3.22：选择题卡片里已经显示了问题，回复正文里同一句问题就去掉（只去最后一次出现）。
 * 存库的正文仍保留问题：回答过的旧消息、以及模型下一轮看到的历史都需要它。
 */
export function stripAskQuestion(text: string, question: string): string {
  const i = question ? text.lastIndexOf(question) : -1;
  if (i < 0) return text;
  return (text.slice(0, i) + text.slice(i + question.length)).trim();
}

export type MessageContent =
  /** thought：对话回合结束时的思考快照（只用于显示，不进模型上下文）。 */
  /** ask（3.20）：对话 agent 用 ask_user 向用户提的选择题；问题本身就是 text，这里只放选项。 */
  | { type: 'text'; text: string; thought?: { ms: number; text: string }; sources?: MemorySource[]; toolEvents?: TurnToolEvent[]; ask?: AskUserPrompt }
  | {
      type: 'task_result';
      taskId: string;
      status: 'done' | 'failed' | 'canceled';
      url: string | null;
      summary: string;
      /**
       * FinalCheck 浏览器验收的结构化结果（issue #40）。
       * 前端按它渲染「FinalCheck 验收通过 · 打开页面 · 截图 · 链接检查」。
       * 可选：老任务没有这项，视频任务只有 verify.video 一条。
       */
      checks?: VerifyCheck[];
      /** 截图产物 URL（桌面 / 手机各一张）。顺序与 checks 无关。 */
      screenshots?: string[];
      /**
       * 可直接下载的产物文件（2026-12 slides 起）。
       * slides 新任务：url 指向 .pptx，files 同时给出 .pptx / .pdf；
       * 老 slides 任务没有 files，前端保留旧的网页预览回退。
       */
      files?: TaskResultFile[];
    }
  | { type: 'uploads'; uploadIds: string[] };

// ---------- 对话回合（CONTRACTS §8.6，issue #43） ----------
/**
 * 一条用户消息的「对话回合」：先跑一个**不起沙箱**的轻量 LLM 回合，
 * 直接流式回答；只有当模型调用 `build` 工具时才建 task、起沙箱、走 agent + 验收。
 */
/**
 * 对话回合里模型可以选的产物类型（`build` 工具的 `type` 枚举）。
 *
 * issue #44 / #57：docx / xlsx 也是可发起的产物——用户说「做一份周报 Word」
 * 或「做一个预算表」时，模型应当调 build 而不是只用文字回答。
 * 它必须始终是 TaskType 的子集（build 出来的任务要能落库），下面有编译期断言。
 */
export const BUILD_TYPES = ['site', 'slides', 'video', 'review', 'docx', 'xlsx'] as const;
export type BuildType = (typeof BUILD_TYPES)[number];

/** 编译期保证 BUILD_TYPES ⊆ TaskType（漏加或拼错会在这里报错）。 */
const BUILD_TYPES_ARE_TASK_TYPES: readonly TaskType[] = BUILD_TYPES;
void BUILD_TYPES_ARE_TASK_TYPES;

export interface ChatTurn {
  /** 回合 id（ULID）。流式事件与 SSE 订阅都用它。 */
  id: string;
  conversationId: string;
  /** 用户那条消息的 id（ULID 字符串形式）。 */
  messageId: string;
  status: 'streaming' | 'done' | 'failed';
  /** 模型决定动手时才有：建好的 task id。 */
  taskId: string | null;
  /** 最终回复全文（结束时写进 assistant text 消息）。 */
  reply: string;
  error: string | null;
  tokensIn: number;
  tokensOut: number;
  createdAt: string;
}

export interface ChatTurnResult {
  turn: ChatTurn;
  /** 本轮新建的消息（用户消息 + 可能已产生的 assistant 回复）。 */
  message: Message;
}
export interface User {
  id: number;
  email: string;
  role: UserRole;
  createdAt: string;
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** issue #82：无痕会话（不读不写记忆、不被搜索过去对话）。老响应没有这个字段。 */
  incognito?: boolean;
  /**
   * 3.15.10：侧栏状态点。只有会话列表接口给；没有任务、也没有进行中的回复时为 null。
   *   running —— 最新任务在排队 / 执行 / 验收，或对话回复正在生成；
   *   done / failed —— 最新任务的结局（前端只在用户还没看过这个结局时显示）。
   * taskId 用来判断「这个结局看过没有」；对话回复进行中时为 null。
   */
  activity?: ConversationActivity | null;
}

export interface ConversationActivity {
  state: 'running' | 'done' | 'failed';
  taskId: string | null;
}

/** 任务状态 → 侧栏状态点（canceled 是用户自己停的，不算出问题，不显示）。 */
export function activityFromTaskStatus(status: string | null | undefined): ConversationActivity['state'] | null {
  if (status === 'queued' || status === 'running' || status === 'verifying') return 'running';
  if (status === 'done') return 'done';
  if (status === 'failed') return 'failed';
  return null;
}

/** issue #82：一条长期记忆（主题条目）。 */
export interface UserMemory {
  id: number;
  topic: string;
  content: string;
  sourceConversationId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** issue #82：记忆相关的两个用户开关。 */
export interface MemorySettings {
  memoryEnabled: boolean;
  chatSearchEnabled: boolean;
}

/** issue #82：一条记忆的来源标记（assistant 消息的 sources 里用它，前端显示「已用记忆」）。 */
export type MemorySource =
  | { kind: 'memory'; id: number; topic: string }
  | { kind: 'chat'; conversationId: string; title: string };

export interface Message {
  id: number;
  conversationId: string;
  taskId: string | null;
  role: MessageRole;
  content: MessageContent;
  createdAt: string;
}

export interface Task {
  id: string;
  conversationId: string;
  type: TaskType;
  status: TaskStatus;
  prompt: string;
  url: string | null;
  error: string | null;
  attempt: number;
  tokensIn: number;
  tokensOut: number;
  /**
   * issue #110 第 2 步：沙箱实测占用（按环节记录）。
   *
   * `sandboxCpuMs` = agent 阶段（写代码、等模型）的 CPU；`sandboxVerifyCpuMs` = 验收阶段
   * （截图 / 转 PDF / 渲染）的 CPU；`sandboxMemPeakBytes` = cgroup 的 memory.peak；
   * `sandboxWallMs` = 任务 wall time。
   * **读不到 cgroup 时是 null**（与 0 含义不同：0 = 读到了但没消耗），老任务也全是 null。
   */
  sandboxCpuMs?: number | null;
  sandboxVerifyCpuMs?: number | null;
  sandboxMemPeakBytes?: number | null;
  sandboxWallMs?: number | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface Invite {
  id: number;
  code: string;
  maxUses: number;
  usedCount: number;
  expiresAt: string | null;
  createdAt: string;
}

export interface ApiError {
  error: { code: string; message: string };
}

// ---------- 对象存储（CONTRACTS §8） ----------
export const BUCKETS = { sites: 'sites', src: 'src', uploads: 'uploads' } as const;

// ---------- 沙箱（CONTRACTS §9） ----------
export type SandboxProfile = 'build' | 'office' | 'render';

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface Sandbox {
  readonly id: string;
  exec(
    cmd: string,
    opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> },
  ): Promise<ExecResult>;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
  putArchive(dir: string, tarGz: Uint8Array): Promise<void>;
  getArchive(dir: string): Promise<Uint8Array>;
  /**
   * 读 cgroup 的实测占用（issue #110 第 2 步）：CPU 累计微秒 + 内存峰值字节。
   *
   * 采集点：agent 开始前、验收前、销毁前各读一次，由调用方做差得到分环节 CPU。
   * **读不到必须返回 null，不能抛**：这会跑在任务收尾路径上，抛错会把
   * 一个本来成功的任务判成失败（issue 明确要求「读不到记 null，不能让任务失败」）。
   * 老驱动 / 假实现没这个方法时调用方按「读不到」处理。
   */
  sampleUsage?(): Promise<{ cpuUseMicros: number | null; memPeakBytes: number | null }>;
  /**
   * 沙箱容器是否被 OOMKilled（issue #141）。
   *
   * 为什么需要：`task_ops` 只能看到 `memory.peak`，看不到「有没有被内核杀过」。
   * site 的 build profile 是 512Mi，实测 `memory.peak` 经常正好顶到 512Mi，
   * 但没有任何证据说明那是「正好用满」还是「被 OOM 杀过一场」—— 没有这个数据就无法
   * 判断要不要把规格提到 768Mi。
   *
   * k8s 驱动读 Pod 的 `containerStatuses[*].lastState.terminated.reason`（以及
   * `state.terminated.reason`）里的 `OOMKilled`；docker 驱动读 `docker inspect` 的
   * `State.OOMKilled`。**读不到返回 null，绝不抛**（同 sampleUsage 的理由）。
   */
  sampleOom?(): Promise<SandboxOomSample>;
  destroy(): Promise<void>;
}

/** 一次 OOM 采样（issue #141）。两个字段都可能为 null：读不到 / 不支持。 */
export interface SandboxOomSample {
  /** 容器是否被 OOMKilled 过（null = 读不到）。 */
  oomKilled: boolean | null;
  /** 内核 OOM 计数（cgroup `memory.oom.group` / v1 `memory.oom_control` 的 oom_kill，可选）。 */
  oomCount?: number | null;
}

/**
 * 建沙箱的参数（issue #66）。
 *
 * `onProgress` 是**慢启动阶段的进度提示**：线上 k8s 首次拉沙箱镜像（约 2.4GB）
 * 可能要几分钟，驱动在这期间每 30 秒调一次，让任务进度里能看到「正在准备运行环境」
 * 而不是一直卡在 running。可选：调用方不关心进度就不传，docker 驱动不用它。
 */
export interface SandboxCreateOptions {
  taskId: string;
  profile: SandboxProfile;
  /** 任务类型：k8s 驱动贴成 Pod 标签 fcloud.type，监控看板按它区分「网页 / 视频 …」。可选，不影响调度。 */
  taskType?: TaskType;
  /**
   * 这是第几次执行（2026-12 事故）：k8s 驱动把它拼进 Pod 名（`sbx-<taskId>-a<attempt>`）。
   *
   * 为什么需要：以前名字只由 taskId 决定，重投后新建的沙箱和上一次同名，
   * 旧沙箱晚到的异步 destroy 会把新的也删掉（k8s 事件：新 Pod 创建 4 秒后被 Killing）。
   * 可选：不传时驱动退回不带后缀的老名字（单测 / 老调用方）。
   */
  attempt?: number;
  /**
   * 慢启动阶段的进度提示。返回 Promise 时驱动会等它落盘再继续轮询
   * （保证进度事件的 seq 顺序与真实先后一致）。
   */
  onProgress?: (message: string) => void | Promise<void>;
}

export interface SandboxDriver {
  create(opts: SandboxCreateOptions): Promise<Sandbox>;
}

export class SandboxCapacityError extends Error {
  constructor(message = 'sandbox capacity exhausted') {
    super(message);
    this.name = 'SandboxCapacityError';
  }
}

export const SANDBOX_WORKDIR = '/workspace';
export * from './llm-gate.js';
