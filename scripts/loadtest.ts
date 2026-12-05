#!/usr/bin/env node
// 并发压测脚本（issue #41 B）。
//
// 用什么：拿管理员给的若干测试账号，几乎同时提交 N 个任务，记录每个任务的
// 排队时长 / 运行时长 / 最终状态 / 重试次数，期间每 5 秒读 /api/admin/system
// 记录节点 CPU / 内存 / 沙箱数 / 队列深度，最后输出一份 Markdown 报告。
//
// 安全边界（重要）：
//   - 代码里**没有任何默认地址**：--base-url 必填，且只接受 http(s)。
//   - 还必须显式给出 --allow-host（目标 host 白名单）。host 不匹配就拒绝执行——
//     这样即使复制粘贴错了地址，也不会打到没打算打的环境。
//   - 默认是演算（dry-run）：打印将访问的 host、账号数、任务数后退出，不发任何请求。
//     真正执行必须显式加 --yes。
//   - 只调用登录 / 开会话 / 发消息 / 读任务 / 读系统状态这几个接口，不调用任何其他写接口。
//   - 不打印密码、Cookie、token；出错只打印状态码与错误码。
//   - 报告只写到当前目录下固定的 `.loadtest/`（已 gitignore），文件名由脚本生成，
//     不接受任何路径参数。
//
// 用法（只在本地 / 测试环境验证过；线上压测由维护者执行）：
//   npx tsx scripts/loadtest.ts --base-url http://127.0.0.1:8000 --allow-host 127.0.0.1 \
//     --admin-email admin@example.com --admin-password ... \
//     --accounts user1@example.com:pass1,user2@example.com:pass2 \
//     --tasks 4 --yes
//
// 账号也可以用环境变量：LOADTEST_ACCOUNTS="a@x:p,b@x:p"、LOADTEST_ADMIN_EMAIL、
// LOADTEST_ADMIN_PASSWORD、LOADTEST_BASE_URL、LOADTEST_ALLOW_HOST（命令行参数优先）。
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

// ---------------------------------------------------------------- 类型

interface Account {
  email: string;
  password: string;
}

interface TaskSample {
  id: string;
  account: string;
  prompt: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  status: string;
  attempt: number;
  error: string | null;
  submitStatus: number;
  /** 排队时长 = startedAt - createdAt；没排上时为 null。 */
  queueMs: number | null;
  /** 运行时长 = finishedAt - startedAt。 */
  runMs: number | null;
  /** 脚本侧判定：done / failed / canceled / timeout（脚本超时，不是服务端状态）。 */
  outcome: 'done' | 'failed' | 'canceled' | 'timeout' | 'unknown';
  /** 重试次数 = attempt - 1。 */
  retries: number;
}

interface SystemSample {
  at: string;
  /** 服务端快照时间（有 10s 缓存，用它识别重复）。 */
  fetchedAt: string | null;
  cpuMillicores: number | null;
  cpuCores: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  sandboxRunning: number | null;
  sandboxQuota: number | null;
  queueMessages: number | null;
  queueDepthMax: number | null;
  queues: Array<{ name: string; messages: number | null; consumers: number | null }>;
}

interface Options {
  /** 已校验的 origin（无尾斜杠、无查询串）。 */
  origin: string;
  allowedHosts: string[];
  admin: Account;
  accounts: Account[];
  tasks: number;
  prompt: string;
  taskType: string;
  timeoutMs: number;
  intervalMs: number;
  yes: boolean;
}

/** 报告输出目录：固定值（已 gitignore）。不接受外部路径输入。 */
const OUTPUT_DIR = '.loadtest';

// ---------------------------------------------------------------- 参数

const USAGE = `用法：
  npx tsx scripts/loadtest.ts --base-url <URL> --allow-host <host> --accounts <邮箱:密码,...> [选项]

必填：
  --base-url <URL>        目标地址（本地用 http://127.0.0.1:8000）。代码里没有默认值。
  --allow-host <host,...> 允许访问的 host 白名单，必须包含 --base-url 的 host（防误打）
  --accounts <列表>       逗号分隔的 邮箱:密码；也可用 LOADTEST_ACCOUNTS

可选：
  --tasks <N>             提交多少个任务（默认 3）
  --admin-email <邮箱>    读 /api/admin/system 用；缺省则跳过系统采样
  --admin-password <密码> 同上（也可用 LOADTEST_ADMIN_PASSWORD）
  --prompt <文本>         任务描述（默认「压测：做一个静态页面」）
  --type <类型>           site | slides | video | review（默认 site）
  --timeout <秒>          单任务等待上限（默认 600）
  --interval <秒>         系统采样间隔（默认 5，与 issue 要求一致）
  --yes                   真的发请求。不加就是演算（只打印计划）

报告固定写到 ./${OUTPUT_DIR}/report-<时间戳>.md（该目录已在 .gitignore 里）。

环境变量（命令行优先）：LOADTEST_BASE_URL / LOADTEST_ALLOW_HOST / LOADTEST_ACCOUNTS /
LOADTEST_ADMIN_EMAIL / LOADTEST_ADMIN_PASSWORD`;

function fail(message: string): never {
  console.error(`错误：${message}\n\n${USAGE}`);
  process.exit(2);
}

function readFlag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) fail(`--${name} 缺少值`);
  return value;
}

/** 账号列表：`a@x:pass,b@x:pass`。密码里可以有冒号（只按第一个冒号切）。 */
function parseAccounts(raw: string): Account[] {
  const accounts = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map((entry) => {
      const at = entry.indexOf(':');
      if (at <= 0) fail('账号格式应为 邮箱:密码（邮箱段为空）');
      return { email: entry.slice(0, at), password: entry.slice(at + 1) };
    });
  if (accounts.length === 0) fail('--accounts 不能为空');
  return accounts;
}

/**
 * 只允许 host 出现在白名单里的 http(s) 地址（issue 要求「地址走参数」，这里再加一道闸）。
 * 白名单可以写 host:port（精确）或 host（任意端口）；两处都不匹配才拒绝。
 */
function parseTarget(raw: string, allowedHosts: string[]): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail('--base-url 不是合法 URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') fail('--base-url 只支持 http / https');
  if (url.search || url.hash) fail('--base-url 不能带查询串或 fragment');
  if (!allowedHosts.includes(url.host) && !allowedHosts.includes(url.hostname)) {
    fail(`目标 host「${url.host}」不在 --allow-host 白名单（${allowedHosts.join(', ')}）里`);
  }
  return url.origin;
}

function parseArgs(argv: string[]): Options {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    process.exit(0);
  }

  const baseUrlRaw = readFlag(argv, 'base-url') ?? process.env.LOADTEST_BASE_URL ?? '';
  if (!baseUrlRaw) fail('缺少 --base-url（本脚本不提供任何默认地址，避免误打线上）');

  const allowRaw = readFlag(argv, 'allow-host') ?? process.env.LOADTEST_ALLOW_HOST ?? '';
  if (!allowRaw) fail('缺少 --allow-host（目标 host 白名单，防止误打到没打算打的环境）');
  const allowedHosts = allowRaw.split(',').map((host) => host.trim()).filter((host) => host !== '');
  if (allowedHosts.length === 0) fail('--allow-host 不能为空');

  const origin = parseTarget(baseUrlRaw, allowedHosts);

  const accountsRaw = readFlag(argv, 'accounts') ?? process.env.LOADTEST_ACCOUNTS ?? '';
  if (!accountsRaw) fail('缺少 --accounts');
  const accounts = parseAccounts(accountsRaw);

  const adminEmail = readFlag(argv, 'admin-email') ?? process.env.LOADTEST_ADMIN_EMAIL;
  const adminPassword = readFlag(argv, 'admin-password') ?? process.env.LOADTEST_ADMIN_PASSWORD;
  // 两个都给才采样；只给一个说明配错了。
  if (Boolean(adminEmail) !== Boolean(adminPassword)) fail('--admin-email 与 --admin-password 要一起给');
  const admin = { email: adminEmail ?? '', password: adminPassword ?? '' };

  const numberFlag = (name: string, fallback: number): number => {
    const raw = readFlag(argv, name);
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) fail(`--${name} 必须是正数`);
    return n;
  };

  return {
    origin,
    allowedHosts,
    admin,
    accounts,
    tasks: Math.trunc(numberFlag('tasks', 3)),
    prompt: readFlag(argv, 'prompt') ?? '压测：做一个静态页面',
    taskType: readFlag(argv, 'type') ?? 'site',
    timeoutMs: Math.trunc(numberFlag('timeout', 600) * 1000),
    intervalMs: Math.trunc(numberFlag('interval', 5) * 1000),
    yes: argv.includes('--yes'),
  };
}

// ---------------------------------------------------------------- 并发上限

/**
 * 每个用户同时最多 2 个任务（CONTRACTS §4 / LIMITS.maxRunningPerUser）。
 * 先按这个算需要几个账号，避免脚本一开始就被 429 打回来。
 */
function requiredAccounts(tasks: number, maxRunningPerUser: number): number {
  return Math.ceil(tasks / maxRunningPerUser);
}

// ---------------------------------------------------------------- HTTP
//
// 所有请求都从 Client 发出：base origin 与 host 白名单在构造时已校验，
// 路径由调用方以 /api/... 常量给出，不存在「由外部字符串拼出任意 URL」的分支。

class Client {
  constructor(private readonly origin: string) {}

  /** 只接受以 /api/ 开头的相对路径，拼到已校验的 origin 上。 */
  private url(path: string): string {
    if (!path.startsWith('/api/')) throw new Error(`内部错误：非法 API 路径 ${path}`);
    return `${this.origin}${path}`;
  }

  async post(path: string, body: unknown, cookie?: string): Promise<{ status: number; data: unknown; cookie: string }> {
    const response = await fetch(this.url(path), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    return { status: response.status, data: parseJson(text), cookie: sessionCookie(response) };
  }

  async get(path: string, cookie?: string): Promise<{ status: number; data: unknown }> {
    const response = await fetch(this.url(path), {
      headers: cookie ? { cookie } : {},
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    return { status: response.status, data: parseJson(text) };
  }
}

function parseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function sessionCookie(response: Response): string {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const list = headers.getSetCookie?.() ?? [];
  // 只取 name=value 部分；不打印、不落盘。
  return list.map((line) => line.split(';')[0]).filter((pair) => pair?.includes('=')).join('; ');
}

/** 从错误响应里只取 code（不打印 body，避免把回显内容带进日志）。 */
function errorCode(data: unknown): string {
  const code = (data as { error?: { code?: unknown } } | null)?.error?.code;
  return typeof code === 'string' ? code : 'UNKNOWN';
}

interface Session {
  cookie: string;
}

async function login(client: Client, account: Account): Promise<Session> {
  const result = await client.post('/api/auth/login', { email: account.email, password: account.password });
  if (result.status !== 200) {
    throw new Error(`账号 ${account.email} 登录失败：HTTP ${result.status} ${errorCode(result.data)}`);
  }
  if (!result.cookie) throw new Error(`账号 ${account.email} 登录后没有拿到会话 cookie`);
  return { cookie: result.cookie };
}

// ---------------------------------------------------------------- 提交与等待

interface TaskRef {
  id: string;
  account: string;
  prompt: string;
  createdAt: string;
  submitStatus: number;
}

async function submitTasks(options: Options, client: Client, sessions: Session[]): Promise<TaskRef[]> {
  const conversationIds: string[] = [];
  for (const session of sessions) {
    const created = await client.post('/api/conversations', { title: '压测会话' }, session.cookie);
    if (created.status !== 201) throw new Error(`建会话失败：HTTP ${created.status} ${errorCode(created.data)}`);
    conversationIds.push((created.data as { conversation: { id: string } }).conversation.id);
  }

  // 所有提交同时发出：这才是「并发压测」，而不是串行排队。
  const submissions = Array.from({ length: options.tasks }, (_, index) => {
    const slot = index % sessions.length;
    const session = sessions[slot]!;
    const conversationId = conversationIds[slot]!;
    const account = options.accounts[slot]!.email;
    const prompt = `${options.prompt} #${index + 1}`;
    return (async (): Promise<TaskRef | null> => {
      const result = await client.post(
        `/api/conversations/${conversationId}/messages`,
        { text: prompt, taskType: options.taskType },
        session.cookie,
      );
      if (result.status !== 202) {
        console.warn(`  第 ${index + 1} 个任务提交被拒：HTTP ${result.status} ${errorCode(result.data)}`);
        return null;
      }
      const task = (result.data as { task: { id: string; createdAt: string } }).task;
      return { id: task.id, account, prompt, createdAt: task.createdAt, submitStatus: result.status };
    })();
  });

  const tasks: TaskRef[] = [];
  for (const result of await Promise.all(submissions)) if (result) tasks.push(result);
  return tasks;
}

const TERMINAL = new Set(['done', 'failed', 'canceled']);

function duration(from: string | null, to: string | null): number | null {
  if (!from || !to) return null;
  const start = Date.parse(from);
  const end = Date.parse(to);
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
}

function outcomeOf(status: string): TaskSample['outcome'] {
  return status === 'done' || status === 'failed' || status === 'canceled' ? status : 'unknown';
}

/** 轮询任务直到全部终态（或脚本超时）。 */
async function waitForTasks(
  options: Options,
  client: Client,
  tasks: TaskRef[],
  sessionFor: (email: string) => Session,
): Promise<TaskSample[]> {
  const deadline = Date.now() + options.timeoutMs;
  const pending = new Map(tasks.map((task) => [task.id, task]));
  const samples: TaskSample[] = [];

  while (pending.size > 0 && Date.now() < deadline) {
    for (const task of [...pending.values()]) {
      const result = await client.get(`/api/tasks/${task.id}`, sessionFor(task.account).cookie);
      if (result.status !== 200) continue;
      const detail = (result.data as { task: Record<string, unknown> }).task;
      const status = String(detail.status);
      if (!TERMINAL.has(status)) continue;

      const startedAt = typeof detail.startedAt === 'string' ? detail.startedAt : null;
      const finishedAt = typeof detail.finishedAt === 'string' ? detail.finishedAt : null;
      const attempt = typeof detail.attempt === 'number' ? detail.attempt : 1;
      samples.push({
        id: task.id,
        account: task.account,
        prompt: task.prompt,
        createdAt: task.createdAt,
        startedAt,
        finishedAt,
        status,
        attempt,
        error: typeof detail.error === 'string' ? detail.error.slice(0, 200) : null,
        submitStatus: task.submitStatus,
        queueMs: duration(task.createdAt, startedAt),
        runMs: duration(startedAt, finishedAt),
        outcome: outcomeOf(status),
        retries: Math.max(0, attempt - 1),
      });
      pending.delete(task.id);
    }
    if (pending.size > 0) await new Promise((done) => setTimeout(done, 1_000));
  }

  // 超时仍未结束的也记进报告（否则报告会「看起来全成功」）。
  for (const task of pending.values()) {
    samples.push({
      id: task.id,
      account: task.account,
      prompt: task.prompt,
      createdAt: task.createdAt,
      startedAt: null,
      finishedAt: null,
      status: 'unknown',
      attempt: 1,
      error: null,
      submitStatus: task.submitStatus,
      queueMs: null,
      runMs: null,
      outcome: 'timeout',
      retries: 0,
    });
  }
  return samples;
}

// ---------------------------------------------------------------- 系统采样

interface SystemPayload {
  node?: {
    cpuCores?: number | null;
    cpuMillicores?: number | null;
    memoryUsedBytes?: number | null;
    memoryTotalBytes?: number | null;
  } | null;
  sandbox?: { running?: number | null; quota?: number | null } | null;
  queues?: Array<{ name: string; messages: number | null; consumers: number | null }> | null;
  fetchedAt?: string;
}

function pickSystem(payload: SystemPayload): SystemSample {
  const queues = (payload.queues ?? []).map((queue) => ({
    name: String(queue.name),
    messages: typeof queue.messages === 'number' ? queue.messages : null,
    consumers: typeof queue.consumers === 'number' ? queue.consumers : null,
  }));
  const messages = queues.map((queue) => queue.messages).filter((value): value is number => value !== null);
  return {
    at: new Date().toISOString(),
    fetchedAt: typeof payload.fetchedAt === 'string' ? payload.fetchedAt : null,
    cpuMillicores: payload.node?.cpuMillicores ?? null,
    cpuCores: payload.node?.cpuCores ?? null,
    memoryUsedBytes: payload.node?.memoryUsedBytes ?? null,
    memoryTotalBytes: payload.node?.memoryTotalBytes ?? null,
    sandboxRunning: payload.sandbox?.running ?? null,
    sandboxQuota: payload.sandbox?.quota ?? null,
    queueMessages: messages.length ? messages.reduce((sum, value) => sum + value, 0) : null,
    queueDepthMax: messages.length ? Math.max(...messages) : null,
    queues,
  };
}

/**
 * 每 intervalMs 采一次，直到 stop()。
 * /api/admin/system 服务端有 10 秒缓存，5 秒采样会有一半是同一快照——
 * 报告里因此同时记 fetchedAt，便于识别重复。
 */
function startSampling(options: Options, client: Client, session: Session | null): { stop: () => Promise<SystemSample[]> } {
  const samples: SystemSample[] = [];
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;

  const once = async (): Promise<void> => {
    if (!session || stopped) return;
    try {
      const result = await client.get('/api/admin/system', session.cookie);
      if (result.status === 200) samples.push(pickSystem(result.data as SystemPayload));
    } catch {
      // 采样失败不影响压测主流程：报告中会体现为采样缺口。
    }
  };

  if (session) {
    void once();
    timer = setInterval(() => void once(), options.intervalMs);
  }

  return {
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      await once(); // 收尾再采一次（此时队列已排空）
      return samples;
    },
  };
}

// ---------------------------------------------------------------- 报告

const pct = (values: number[], p: number): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? null;
};

const fmtMs = (ms: number | null): string => {
  if (ms === null) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`;
};

const fmtBytes = (bytes: number | null): string => {
  if (bytes === null) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
};

const fmtNum = (value: number | null): string => (value === null ? '—' : String(value));

function markdown(options: Options, tasks: TaskSample[], samples: SystemSample[], startedAt: number): string {
  const elapsed = Date.now() - startedAt;
  const count = (outcome: TaskSample['outcome']): number => tasks.filter((task) => task.outcome === outcome).length;
  const queueTimes = tasks.map((task) => task.queueMs).filter((value): value is number => value !== null);
  const runTimes = tasks.map((task) => task.runMs).filter((value): value is number => value !== null);
  const retries = tasks.reduce((sum, task) => sum + task.retries, 0);
  const uniqueSnapshots = new Set(samples.map((sample) => sample.fetchedAt ?? sample.at)).size;
  const peak = (values: Array<number | null>): number | null => {
    const numbers = values.filter((value): value is number => value !== null);
    return numbers.length ? Math.max(...numbers) : null;
  };
  const quota = samples.find((sample) => sample.sandboxQuota !== null)?.sandboxQuota ?? null;
  const cores = samples.find((sample) => sample.cpuCores !== null)?.cpuCores ?? null;

  const lines: string[] = [];
  lines.push('# 并发压测报告', '');
  lines.push(`- 目标：\`${options.origin}\``);
  lines.push(`- 时间：${new Date(startedAt).toISOString()}（耗时 ${fmtMs(elapsed)}）`);
  lines.push(`- 任务数：${tasks.length} / 请求 ${options.tasks}，账号 ${options.accounts.length} 个，类型 \`${options.taskType}\``);
  lines.push(`- 系统采样：${samples.length} 次（${uniqueSnapshots} 个不同快照，间隔 ${options.intervalMs / 1000}s）`);
  lines.push('');
  lines.push('## 汇总', '');
  lines.push('| 指标 | 值 |');
  lines.push('|---|---|');
  lines.push(`| 成功 / 失败 / 取消 / 超时 | ${count('done')} / ${count('failed')} / ${count('canceled')} / ${count('timeout')} |`);
  lines.push(`| 排队时长 p50 / p95 | ${fmtMs(pct(queueTimes, 50))} / ${fmtMs(pct(queueTimes, 95))} |`);
  lines.push(`| 运行时长 p50 / p95 | ${fmtMs(pct(runTimes, 50))} / ${fmtMs(pct(runTimes, 95))} |`);
  lines.push(`| 重试总数 | ${retries} |`);
  lines.push(`| 峰值 CPU | ${fmtNum(peak(samples.map((sample) => sample.cpuMillicores)))} m${cores === null ? '' : ` / ${cores} 核`} |`);
  lines.push(`| 峰值内存 | ${fmtBytes(peak(samples.map((sample) => sample.memoryUsedBytes)))} |`);
  lines.push(`| 峰值沙箱数 | ${fmtNum(peak(samples.map((sample) => sample.sandboxRunning)))}${quota === null ? '' : ` / ${quota}`} |`);
  lines.push(`| 峰值队列深度 | ${fmtNum(peak(samples.map((sample) => sample.queueDepthMax)))} |`);
  lines.push('');
  lines.push('> k8s 相关指标（CPU / 内存 / 沙箱数）在本地 docker 环境读不到，显示为「—」属正常：');
  lines.push('> 这些字段来自 `/api/admin/system`，只有在集群里（api 挂了 SA token）才有值。');
  lines.push('');
  const oldest = samples.find((sample) => sample.fetchedAt !== null)?.fetchedAt;
  if (oldest) {
    lines.push(`> 最早的快照 fetchedAt：${oldest}（服务端缓存 10s，5s 采样时相邻两条可能相同）。`);
    lines.push('');
  }

  lines.push('## 明细', '');
  lines.push('| # | 任务 | 账号 | 状态 | 重试 | 排队 | 运行 | 提交 | 错误 |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  tasks.forEach((task, index) => {
    const error = task.error ? task.error.replace(/\|/g, '\\|') : '—';
    lines.push(
      `| ${index + 1} | \`${task.id}\` | ${task.account} | ${task.outcome} | ${task.retries} | ` +
      `${fmtMs(task.queueMs)} | ${fmtMs(task.runMs)} | ${task.submitStatus} | ${error} |`,
    );
  });
  lines.push('');

  if (samples.length > 0) {
    lines.push('## 系统采样', '');
    lines.push('| 时间 | CPU | 内存 | 沙箱 | 队列（max / 合计） | 快照 |');
    lines.push('|---|---|---|---|---|---|');
    for (const sample of samples) {
      const sandbox = `${fmtNum(sample.sandboxRunning)}${sample.sandboxQuota === null ? '' : ` / ${sample.sandboxQuota}`}`;
      const queues = `${fmtNum(sample.queueDepthMax)} / ${fmtNum(sample.queueMessages)}`;
      const snapshot = sample.fetchedAt ? sample.fetchedAt.slice(11, 19) : '—';
      lines.push(
        `| ${sample.at.slice(11, 19)} | ${fmtNum(sample.cpuMillicores)} m | ` +
        `${fmtBytes(sample.memoryUsedBytes)} / ${fmtBytes(sample.memoryTotalBytes)} | ${sandbox} | ${queues} | ${snapshot} |`,
      );
    }
    lines.push('');
    const queues = samples.at(-1)?.queues ?? [];
    if (queues.length > 0) {
      lines.push('最后一条采样里的队列明细：', '');
      lines.push('| 队列 | 消息数 | 消费者 |');
      lines.push('|---|---|---|');
      for (const queue of queues) lines.push(`| ${queue.name} | ${fmtNum(queue.messages)} | ${fmtNum(queue.consumers)} |`);
      lines.push('');
    }
  }

  lines.push('## 说明', '');
  lines.push('- 排队时长 = `startedAt - createdAt`；运行时长 = `finishedAt - startedAt`；重试次数 = `attempt - 1`。');
  lines.push('- 所有指标来自 `GET /api/tasks/:id` 与 `GET /api/admin/system`，脚本不直连数据库。');
  lines.push('- 本脚本只用于本地 / 测试环境验证；线上压测由维护者执行。');
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------- 主流程

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const needed = requiredAccounts(options.tasks, 2);

  if (options.accounts.length < needed) {
    fail(
      `每用户同时最多 2 个任务，${options.tasks} 个任务至少需要 ${needed} 个账号（当前 ${options.accounts.length} 个）。` +
      '再多加几个账号，或减少 --tasks。',
    );
  }

  const client = new Client(options.origin);
  console.log(`目标：${options.origin}（白名单：${options.allowedHosts.join(', ')}）`);
  console.log(`账号：${options.accounts.length} 个；任务：${options.tasks} 个；类型：${options.taskType}`);
  console.log(
    `系统采样：${options.admin.email ? `每 ${options.intervalMs / 1000}s 一次（管理员 ${options.admin.email}）` : '未配置管理员，跳过'}`,
  );

  if (!options.yes) {
    console.log('\n这是演算（dry-run）：没有发出任何请求。确认无误后加 --yes 真正执行。');
    console.log(`报告将写到：${resolve(OUTPUT_DIR)}/report-<时间戳>.md`);
    return;
  }

  const startedAt = Date.now();

  console.log('\n登录…');
  const sessions: Session[] = [];
  for (const account of options.accounts) sessions.push(await login(client, account));
  const sessionFor = (email: string): Session => sessions[Math.max(0, options.accounts.findIndex((a) => a.email === email))]!;

  let adminSession: Session | null = null;
  if (options.admin.email) {
    try {
      adminSession = await login(client, options.admin);
      console.log('管理员已登录，开始系统采样');
    } catch (error) {
      // 管理员登录失败不该让整轮压测白跑：任务指标仍然有效。
      console.warn(`系统采样被跳过：${(error as Error).message}`);
    }
  }

  const sampler = startSampling(options, client, adminSession);

  console.log('提交任务…');
  const submitted = await submitTasks(options, client, sessions);
  console.log(`已提交 ${submitted.length} 个任务，等待终态（单任务上限 ${options.timeoutMs / 1000}s）…`);

  const tasks = await waitForTasks(options, client, submitted, sessionFor);
  const samples = await sampler.stop();

  const report = markdown(options, tasks, samples, startedAt);
  // 目录是常量、文件名是脚本生成的时间戳：没有外部输入参与路径拼接。
  const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, '-');
  const dir = resolve(OUTPUT_DIR);
  mkdirSync(dir, { recursive: true });
  const reportPath = resolve(dir, `report-${stamp}.md`);
  writeFileSync(reportPath, report);

  const ok = tasks.filter((task) => task.outcome === 'done').length;
  console.log(`\n完成：${ok}/${tasks.length} 成功，报告写到 ${reportPath}`);
  if (ok < tasks.length) process.exitCode = 1;
}

main().catch((error: unknown) => {
  // 只打印消息：错误对象里可能带 URL（含查询串），不整段 dump。
  console.error(`压测失败：${(error as Error).message}`);
  process.exitCode = 1;
});
