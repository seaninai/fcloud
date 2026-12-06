#!/usr/bin/env node
// 重活令牌压测 / 正确性验证的执行器（由 scripts/stress/heavy-token.sh 调用，也可单独跑）。
//
// 做的事：
//   1. 登录 api、并发提交一批固定混合比例的任务（site / slides / docx / video）；
//   2. 轮询任务到终态，记录每任务的排队 / 执行 / 总耗时；
//   3. 每 2 秒采一次节点 CPU / 内存 / 可用内存 / swap / steal（/proc/stat 差分）和沙箱数
//      （kubectl Pod 列表；本地/自测退回 Docker API / CLI）；kubelet metrics 作兜底；
//   4. 可选：中途 kill -9 一个 worker Pod，验证新 worker 接管、任务仍能到终态；
//   5. 结束后等 TTL，再发一个探针任务触发令牌清理，读 Redis 的 heavy:leases / heavy:queue；
//   6. 解析 worker 日志里的 heavy_wait 行，算重活排队时间、降级次数及降级时刻的 CPU；
//   7. 输出 report.json + report.md（吞吐、wall P50/P95、失败数、节点 CPU/内存峰值、steal%）；
//   8. --from-report <json> 用已有压测报告的任务数据重算 summary，并采一小段实时节点窗口，
//      用于不重跑压测的采样/报表自测。
//
// 只依赖 Node 内置模块和 kubectl（自测时可用 Docker socket / CLI 数沙箱）。不做任何线上写操作，
// 除非显式传 --kill-worker；登录 / 提交任务用的凭据只从环境变量或参数读，不打印。
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------- 配置

function envNum(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? value : undefined;
}

function flag(name) {
  return process.argv.includes(`--${name}`);
}

function argNum(name, envName, fallback) {
  const raw = arg(name);
  if (raw === undefined) return envNum(envName, fallback);
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const CFG = {
  baseUrl: (arg('base-url') ?? process.env.STRESS_BASE_URL ?? 'http://127.0.0.1:8000').replace(/\/+$/, ''),
  adminEmail: arg('admin-email') ?? process.env.STRESS_ADMIN_EMAIL ?? '',
  adminPassword: arg('admin-password') ?? process.env.STRESS_ADMIN_PASSWORD ?? '',
  cookie: process.env.STRESS_COOKIE ?? '',
  accountsFile: arg('accounts-file') ?? process.env.STRESS_ACCOUNTS_FILE ?? '',
  /**
   * --as-user <email>：不登录、不用密码 / Cookie，在 api 容器里（kubectl exec）
   * 用 api 自己的建任务逻辑以这个用户身份提交。并发 / 频率 / 每日额度都按该用户的
   * 覆盖（users 表的三列）算，NULL 时用全站默认。
   */
  asUser: arg('as-user') ?? process.env.STRESS_AS_USER ?? '',
  apiTarget: process.env.STRESS_API_TARGET ?? 'deploy/api',
  stressCliPath: process.env.STRESS_CLI_PATH ?? 'api/dist/stress-cli.js',
  maxRunningPerUser: envNum('STRESS_MAX_RUNNING_PER_USER', 2),
  dryRun: flag('dry-run') || process.env.STRESS_DRY_RUN === '1',
  runId: arg('run-id') ?? process.env.STRESS_RUN_ID ?? `run-${Date.now()}`,
  tasks: Number(arg('tasks') ?? process.env.STRESS_TASKS ?? 10),
  mix: arg('mix') ?? process.env.STRESS_MIX ?? 'site=5,slides=2,docx=1,video=2',
  concurrency: Math.max(1, Number(arg('concurrency') ?? process.env.STRESS_CONCURRENCY ?? 5)),
  outDir: resolve(arg('out-dir') ?? process.env.STRESS_OUT_DIR ?? '.stress'),
  killAfterMs: envNum('STRESS_KILL_AFTER_MS', 0),
  killWorker: flag('kill-worker') || process.env.STRESS_KILL_WORKER === '1',
  pollMs: argNum('poll-ms', 'STRESS_POLL_MS', 1_000),
  sampleMs: argNum('sample-ms', 'STRESS_SAMPLE_MS', 2_000),
  timeoutMs: argNum('timeout-ms', 'STRESS_TIMEOUT_MS', 15 * 60_000),
  appNamespace: process.env.STRESS_APP_NAMESPACE ?? 'fcloud',
  sandboxNamespace: process.env.STRESS_SANDBOX_NAMESPACE ?? 'fcloud-sandbox',
  redisPod: process.env.STRESS_REDIS_POD ?? 'redis-0',
  leaseMs: envNum('STRESS_LEASE_MS', 60_000),
  queueAliveMs: envNum('STRESS_QUEUE_ALIVE_MS', 30_000),
  sweepProbe: process.env.STRESS_SWEEP_PROBE !== '0' && !flag('no-sweep-probe'),
  kubectl: process.env.STRESS_KUBECTL ?? 'kubectl',
  kubeContext: process.env.STRESS_KUBE_CONTEXT ?? '',
  cap: Number(process.env.STRESS_CAP ?? 0),
  heavy: process.env.STRESS_HEAVY ?? 'unknown',
  // 当时用的令牌总份额（HEAVY_TOKENS_TOTAL）。分级压测把 cap / heavy / tokensTotal 一起记进报告，
  // 否则事后看报告分不清「这份报告是 3 份还是 6 份令牌」。
  tokensTotal: process.env.STRESS_TOKENS_TOTAL ?? '',
  renderMemory: process.env.STRESS_RENDER_MEMORY ?? '',
  videoFrames: process.env.STRESS_VIDEO_FRAMES ?? '',
  mode: process.env.STRESS_MODE ?? 'local',
  skipMetrics: process.env.STRESS_SKIP_METRICS === '1',
  /**
   * --from-report <report.json>：不登录 / 不提交，用一份已有压测报告里的 tasks / heavyWaits /
   * tokensAtEnd 重算 summary，同时用当前节点的 /proc 采样器再采一小段窗口（默认 8s）。
   * 用于「用现有压测数据自测采样与报告」，不碰生产、不改配额。
   */
  fromReport: arg('from-report') ?? process.env.STRESS_FROM_REPORT ?? '',
  replayMs: argNum('replay-ms', 'STRESS_REPLAY_MS', 8_000),
  /**
   * 节点采样源：auto = /proc 可用就用（含 local / existing），否则回退 kubelet / kubectl top；
   * 1 = 强制 /proc（读不到再回退 kubelet）；0 = 强制 kubelet。
   */
  nodeProc: (() => {
    const inline = process.argv.find((value) => value.startsWith('--node-proc='))?.split('=')[1];
    const raw = inline ?? arg('node-proc') ?? (flag('node-proc') ? '1' : (process.env.STRESS_NODE_PROC ?? 'auto'));
    return ['auto', '0', '1'].includes(raw) ? raw : 'auto';
  })(),
  procStatPath: process.env.STRESS_PROC_STAT_PATH ?? '/proc/stat',
  procMeminfoPath: process.env.STRESS_PROC_MEMINFO_PATH ?? '/proc/meminfo',
  procVmstatPath: process.env.STRESS_PROC_VMSTAT_PATH ?? '/proc/vmstat',
  /** existing 模式下是否允许 Docker 兜底数沙箱（默认关：Docker daemon 未必是任务所在节点）。 */
  dockerSandbox: process.env.STRESS_DOCKER_SANDBOX === '1',
};

const runDir = resolve(CFG.outDir, CFG.runId);
// dry-run 不写报告目录（也不碰集群）
if (!CFG.dryRun) mkdirSync(runDir, { recursive: true });

// ---------------------------------------------------------------- 小工具

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function log(message) {
  console.log(`[stress] ${message}`);
}

function fail(message) {
  console.error(`[stress] 错误：${message}`);
  process.exit(2);
}

async function http(path, init = {}) {
  const res = await fetch(`${CFG.baseUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(init.timeoutMs ?? 15_000),
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers, text };
}

async function kubectl(args, opts = {}) {
  const full = CFG.kubeContext ? [`--context`, CFG.kubeContext, ...args] : args;
  return execFileAsync(CFG.kubectl, full, {
    env: { ...process.env, ...(process.env.KUBECONFIG ? { KUBECONFIG: process.env.KUBECONFIG } : {}) },
    maxBuffer: 64 * 1024 * 1024,
    timeout: opts.timeout ?? 30_000,
    windowsHide: true,
  });
}

async function kubectlSafe(args, opts = {}) {
  try {
    const result = await kubectl(args, opts);
    return { ok: true, stdout: result.stdout };
  } catch (e) {
    // exec 失败时 stdout 里可能有 CLI 的结构化错误（{ ok: false, error }），一起带出来
    return { ok: false, error: e.stderr || e.message, stdout: typeof e.stdout === 'string' ? e.stdout : '' };
  }
}

/**
 * 在 api 容器里跑 stress-cli（--as-user 路径）。
 * CLI 的 stdout 只有一行 JSON：{ ok: true, ... } 或 { ok: false, error }。
 * 失败时也要解析 stdout（429 之类的业务错误是 CLI 自己输出后 exit 2 的）。
 */
async function stressCli(args) {
  const res = await kubectlSafe(
    ['exec', '-n', CFG.appNamespace, CFG.apiTarget, '--', 'node', CFG.stressCliPath, ...args],
    { timeout: 60_000 },
  );
  let payload = null;
  const line = (res.stdout ?? '').trim().split('\n').filter(Boolean).at(-1) ?? '';
  if (line) {
    try {
      payload = JSON.parse(line);
    } catch {
      payload = null;
    }
  }
  return { res, payload };
}

/** --as-user 前先确认 api 镜像里有 CLI（旧镜像会报 Cannot find module，逐条提交都超时）。 */
async function ensureStressCli() {
  if (!CFG.asUser) return;
  const res = await kubectlSafe(
    ['exec', '-n', CFG.appNamespace, CFG.apiTarget, '--', 'sh', '-c', 'test -f "$1"', '_', CFG.stressCliPath],
    { timeout: 30_000 },
  );
  if (!res.ok) {
    fail(`api 镜像里没有 ${CFG.stressCliPath} —— 先部署包含 stress-cli 的 api 镜像再跑 --as-user` +
      (res.error ? `（${String(res.error).split('\n')[0]}）` : ''));
  }
}

/** 解析 `site=5,slides=2` 形式的混合比例。 */
function parseMix(raw) {
  const counts = new Map();
  for (const part of raw.split(',')) {
    const [type, value] = part.split('=').map((s) => s.trim());
    if (!type || !value) fail(`--mix 格式应为 site=5,slides=2,docx=1,video=2（收到 ${raw}）`);
    if (!['site', 'slides', 'docx', 'xlsx', 'video', 'review'].includes(type)) fail(`未知任务类型：${type}`);
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0) fail(`--mix 里 ${type} 的数量不合法`);
    counts.set(type, (counts.get(type) ?? 0) + n);
  }
  return counts;
}

/** 固定顺序的混合任务（同一批任务在每组里顺序一致）。 */
function buildBatch() {
  const counts = parseMix(CFG.mix);
  const sum = [...counts.values()].reduce((a, b) => a + b, 0);
  if (sum !== CFG.tasks) {
    fail(`--tasks=${CFG.tasks} 与 --mix 总数 ${sum} 不一致。调任务数时同步改 mix，保证每组是同一批任务。`);
  }
  const entries = [];
  for (const [type, n] of counts) for (let i = 0; i < n; i++) entries.push({ type, nth: i });
  // 用固定哈希排序：与提交顺序无关，三组拿到完全相同的类型序列。
  const hash = (value) => {
    let h = 2166136261;
    for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), 16777619);
    return h >>> 0;
  };
  entries.sort((a, b) => hash(`${a.type}:${a.nth}`) - hash(`${b.type}:${b.nth}`));
  return entries.map((entry, index) => ({
    index: index + 1,
    type: entry.type,
    prompt: `[stress:${entry.type}:${index + 1}] 压测任务 ${index + 1}：${(entry.type === 'video' ? '做一个 6 秒产品介绍动画' : entry.type === 'docx' ? '写一份本周工作周报' : entry.type === 'slides' ? '做一个三页产品演示稿' : '做一个产品介绍页面')}（压测，可忽略内容）`,
  }));
}

const nearest = (value, list, key) => {
  let best = null;
  let distance = Infinity;
  for (const item of list) {
    const d = Math.abs(item[key] - value);
    if (d < distance) {
      distance = d;
      best = item;
    }
  }
  return best;
};

const pct = (values, p) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
};

const avg = (values) => (values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length);

const fmtMs = (ms) => {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
};

const fmtBytes = (bytes) => {
  if (bytes === null || bytes === undefined) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
};

/** 采样错误进报告前脱敏：kubectl 的 stderr 可能带 API URL / IP，不能原样落到 report.json。 */
function safeError(message) {
  const line = String(message ?? '').split('\n').map((part) => part.trim()).find(Boolean) ?? '';
  return line
    .replace(/https?:\/\/[^\s"')\]]+/gi, '<url>')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<ip>')
    .slice(0, 240);
}

// ---------------------------------------------------------------- 登录 / 提交

async function loginAccount(account) {
  const res = await http('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: account.email, password: account.password }),
  });
  if (res.status !== 200) fail(`登录失败（${account.email}）：HTTP ${res.status} ${typeof res.data === 'object' ? res.data.error ?? '' : ''}`);
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const session = cookies.map((c) => c.split(';')[0]).find((c) => c.startsWith('fc_sess='));
  if (!session) fail(`登录成功但没有拿到 fc_sess Cookie（${account.email}）`);
  return session;
}

async function createConversation(cookie, title) {
  const res = await http('/api/conversations', {
    method: 'POST',
    headers: { cookie },
    body: JSON.stringify({ title }),
  });
  if (res.status !== 201) fail(`建会话失败：HTTP ${res.status}`);
  const id = res.data?.conversation?.id;
  if (!id) fail('建会话响应里没有 conversation.id');
  return id;
}

/**
 * 账号池：api 对单个用户有 maxRunningPerUser（默认 2）与 submitsPerMinute（6）限制，
 * 一次压 10 个任务必须用多个账号，否则只有前两个能提交成功。
 * 账号密码从 STRESS_ACCOUNTS_FILE（JSON 数组，0600）或单个 admin 凭据 / Cookie 来。
 */
async function prepareAccounts() {
  if (CFG.asUser) {
    // --as-user：不登录、不需要密码 / Cookie；提交与轮询都走 kubectl exec（api 容器里的 stress-cli）。
    // 整批提交之前先建一个会话（与老路径「每账号一个会话」对齐，历史 / token 口径可比），
    // 不能在提交时懒建：第一批是 Promise.all 并发，谁都拿不到别人建的会话。
    log(`提交方式：--as-user ${CFG.asUser}（kubectl exec ${CFG.apiTarget} 调 ${CFG.stressCliPath}，不需要密码 / Cookie）`);
    const created = await stressCli(['conversation', '--user', CFG.asUser]);
    if (!created.payload?.ok || typeof created.payload.conversationId !== 'string') {
      fail(`建压测会话失败：${created.payload?.error?.message ?? created.res.error ?? '未知错误'}`);
    }
    return [{ email: CFG.asUser, cookie: '', conversationId: created.payload.conversationId }];
  }
  let defs = [];
  if (CFG.accountsFile) {
    try {
      defs = JSON.parse(readFileSync(CFG.accountsFile, 'utf8'));
    } catch (e) {
      fail(`读账号文件失败：${e.message}`);
    }
    if (!Array.isArray(defs) || defs.length === 0) fail('账号文件必须是 [{email,password}] 且非空');
  } else if (CFG.adminEmail && CFG.adminPassword) {
    defs = [{ email: CFG.adminEmail, password: CFG.adminPassword }];
  }

  if (defs.length === 0) {
    if (!CFG.cookie) fail('缺少账号：STRESS_ACCOUNTS_FILE / STRESS_ADMIN_EMAIL+STRESS_ADMIN_PASSWORD / STRESS_COOKIE');
    return [{ email: 'cookie', cookie: CFG.cookie, conversationId: await createConversation(CFG.cookie, `压测 ${CFG.runId}`) }];
  }

  const accounts = [];
  for (const def of defs) {
    const cookie = await loginAccount(def);
    accounts.push({
      email: def.email,
      cookie,
      conversationId: await createConversation(cookie, `压测 ${CFG.runId} ${def.email}`),
    });
  }
  return accounts;
}

async function submit(account, item) {
  const startedAt = Date.now();
  if (CFG.asUser) {
    const args = ['submit', '--user', CFG.asUser, '--type', item.type, '--prompt', item.prompt];
    if (account.conversationId) args.push('--conversation', account.conversationId);
    const { res, payload } = await stressCli(args);
    const taskId = payload?.ok && typeof payload.taskId === 'string' ? payload.taskId : null;
    const error = taskId ? null : (payload?.error?.message ?? res.error ?? '提交失败');
    return {
      ...item,
      taskId,
      submitStatus: taskId ? 202 : (payload?.error?.statusCode ?? 0),
      submitAt: new Date(startedAt).toISOString(),
      apiCreatedAt: taskId && typeof payload.createdAt === 'string' ? payload.createdAt : null,
      submitError: taskId ? null : JSON.stringify(error ?? payload ?? res).slice(0, 300),
    };
  }
  const res = await http(`/api/conversations/${account.conversationId}/messages`, {
    method: 'POST',
    headers: { cookie: account.cookie },
    body: JSON.stringify({ text: item.prompt, taskType: item.type }),
  });
  const task = res.data?.task;
  return {
    ...item,
    taskId: typeof task?.id === 'string' ? task.id : null,
    submitStatus: res.status,
    submitAt: new Date(startedAt).toISOString(),
    apiCreatedAt: typeof task?.createdAt === 'string' ? task.createdAt : null,
    submitError: res.status === 202 ? null : JSON.stringify(res.data).slice(0, 300),
  };
}

// ---------------------------------------------------------------- 采样

const samples = [];
let samplerError = null;

async function nodeName() {
  const res = await kubectlSafe(['get', 'nodes', '-o', 'jsonpath={.items[0].metadata.name}']);
  if (!res.ok || !res.stdout.trim()) throw new Error(res.error ?? '拿不到节点名');
  return res.stdout.trim();
}

/** 从 kubelet /metrics 的一行里取浮点值。 */
function metricValue(line) {
  const index = line.lastIndexOf(' ');
  const n = Number(line.slice(index + 1));
  return Number.isFinite(n) ? n : null;
}

/** 解析 kubelet node metrics。 */
function parseNodeMetrics(text) {
  let busySeconds = 0;
  let idleSeconds = 0;
  const cpus = new Set();
  let memTotal = null;
  let memAvailable = null;
  let swapTotal = null;
  let swapFree = null;
  let oomKills = null;

  for (const line of text.split('\n')) {
    if (line.startsWith('node_cpu_seconds_total{')) {
      const cpu = /cpu="([^"]+)"/.exec(line)?.[1];
      if (cpu) cpus.add(cpu);
      const value = metricValue(line);
      if (value === null) continue;
      if (line.includes('mode="idle"')) idleSeconds += value;
      // iowait 不算 CPU busy；guest/guest_nice 已包含在 user/nice，避免重复计数。
      else if (/mode="(iowait|guest|guest_nice)"/.test(line)) continue;
      else busySeconds += value;
    } else if (line.startsWith('node_memory_MemTotal_bytes ')) {
      memTotal = metricValue(line);
    } else if (line.startsWith('node_memory_MemAvailable_bytes ')) {
      memAvailable = metricValue(line);
    } else if (line.startsWith('node_memory_SwapTotal_bytes ')) {
      swapTotal = metricValue(line);
    } else if (line.startsWith('node_memory_SwapFree_bytes ')) {
      swapFree = metricValue(line);
    } else if (line.startsWith('node_vmstat_oom_kill ')) {
      oomKills = metricValue(line);
    }
  }

  return {
    busySeconds: busySeconds + idleSeconds, // 总 CPU 秒（含 idle），delta 用来算 CPU 核数
    idleSeconds,
    cpuCount: cpus.size || null,
    memUsedBytes: memTotal !== null && memAvailable !== null ? memTotal - memAvailable : null,
    memTotalBytes: memTotal,
    memAvailableBytes: memAvailable,
    swapTotalBytes: swapTotal,
    swapUsedBytes: swapTotal !== null && swapFree !== null ? swapTotal - swapFree : null,
    oomKills,
  };
}

async function readNodeMetrics(node) {
  const res = await kubectlSafe(
    ['get', '--raw', `/api/v1/nodes/${node}/proxy/metrics`],
    { timeout: 20_000 },
  );
  if (!res.ok) throw new Error(res.error ?? 'kubelet metrics 不可读');
  const parsed = parseNodeMetrics(res.stdout);
  // k3s 的 kubelet /metrics 不一定带 node_* 指标（本地 k3d 实测没有）；
  // 解析不出 CPU 核数 / 总内存就切到 kubectl top，避免整份报告都是 0 / null。
  if (parsed.cpuCount === null || parsed.memTotalBytes === null) {
    throw new Error('kubelet metrics 不含 node_* 指标');
  }
  return parsed;
}

/** 兜底：kubectl top node（15s 分辨率）。 */
async function readTopMetrics(node) {
  const res = await kubectlSafe(['top', 'node', node, '--no-headers']);
  if (!res.ok) throw new Error(res.error ?? 'kubectl top 不可用');
  const fields = res.stdout.trim().split(/\s+/);
  if (fields.length < 5) throw new Error(`kubectl top 输出看不懂：${res.stdout.trim()}`);
  const cpu = fields[1].endsWith('m') ? Number(fields[1].slice(0, -1)) / 1000 : Number(fields[1]);
  const mem = fields[3];
  const unit = /([KMGTP]i?)$/.exec(mem)?.[1] ?? '';
  const value = Number(mem.replace(/[KMGTP]i?$/, ''));
  const mul = { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, K: 1000, M: 1000 ** 2, G: 1000 ** 3 }[unit] ?? 1;
  const memUsed = value * mul;
  const memPct = Number.parseFloat(fields[4]);
  return {
    cpuCores: cpu,
    memUsedBytes: memUsed,
    memAvailableBytes: null,
    swapTotalBytes: null,
    swapUsedBytes: null,
    // top 只给百分比，反推总量（20% → 5×）
    memTotalBytes: Number.isFinite(memPct) && memPct > 0 ? memUsed / (memPct / 100) : null,
    cpuPct: Number.parseFloat(fields[2]) || null,
    stealPct: null,
  };
}

/**
 * 读本机 /proc/stat 的 `cpu` 汇总行。
 *
 * 字段顺序（从 `cpu` 这个 token 算第 1 列）：
 *   1 cpu、2 user、3 nice、4 system、5 idle、6 iowait、7 irq、8 softirq、9 steal、10 guest、11 guest_nice
 * 所以「/proc/stat 第 9 字段」= steal，对应 split 后的第 8 个数字（skip 掉 cpu 标签）。
 * guest / guest_nice 不重复计入 total，避免虚拟化时间被算两遍。
 */
function parseProcStat(text) {
  const line = text.split('\n').find((row) => /^cpu\s/.test(row));
  if (!line) return null;
  const fields = line.trim().split(/\s+/).slice(1).map(Number);
  if (fields.length < 8 || fields.slice(0, 8).some((n) => !Number.isFinite(n))) return null;
  const [user, nice, system, idle, iowait, irq, softirq, steal] = fields;
  return {
    total: user + nice + system + idle + iowait + irq + softirq + steal,
    // 只把 idle 算空闲；iowait 单独留着但也不计入 busy（I/O 等待不是 CPU 使用）。
    // 与 kubelet 路径保持一致：mode="iowait"/"guest"/"guest_nice" 都从 busy 里排除。
    idle,
    iowait,
    steal,
    cpuCount: text.split('\n').filter((row) => /^cpu\d+\s/.test(row)).length || null,
  };
}

/** /proc/meminfo 的常用字段（单位 kB → bytes）。 */
function parseProcMeminfo(text) {
  const values = new Map();
  for (const line of text.split('\n')) {
    const match = /^(\w+):\s+(\d+)\s+kB/.exec(line);
    if (match) values.set(match[1], Number(match[2]) * 1024);
  }
  const memTotal = values.get('MemTotal') ?? null;
  const memFree = values.get('MemFree') ?? null;
  const buffers = values.get('Buffers') ?? null;
  const cached = values.get('Cached') ?? null;
  // 旧内核没有 MemAvailable 时不要退回裸 MemFree（会把 cache 全算成占用）；
  // 用 MemFree + Buffers + Cached 近似，三者都缺就留 null。
  const memAvailable = values.get('MemAvailable')
    ?? (memFree !== null && buffers !== null && cached !== null ? memFree + buffers + cached : null);
  const swapTotal = values.get('SwapTotal') ?? null;
  const swapFree = values.get('SwapFree') ?? null;
  return {
    memTotalBytes: memTotal,
    memAvailableBytes: memAvailable,
    memUsedBytes: memTotal !== null && memAvailable !== null ? memTotal - memAvailable : null,
    swapTotalBytes: swapTotal,
    swapUsedBytes: swapTotal !== null && swapFree !== null ? swapTotal - swapFree : null,
  };
}

/** /proc/vmstat 的 oom_kill 计数；缺文件/缺字段返回 null。 */
function parseProcVmstat(text) {
  const match = /^oom_kill\s+(\d+)/m.exec(text);
  return match ? Number(match[1]) : null;
}

function readProcRaw() {
  const stat = parseProcStat(readFileSync(CFG.procStatPath, 'utf8'));
  if (!stat) throw new Error(`${CFG.procStatPath} 里没有完整的 cpu 字段（需要至少 9 列含 steal）`);
  const mem = parseProcMeminfo(readFileSync(CFG.procMeminfoPath, 'utf8'));
  let oomKills = null;
  try {
    oomKills = parseProcVmstat(readFileSync(CFG.procVmstatPath, 'utf8'));
  } catch {
    /* 没有 /proc/vmstat 就留 null */
  }
  return { ...stat, ...mem, oomKills };
}

function procReadable() {
  try {
    return readProcRaw() !== null;
  } catch {
    return false;
  }
}

/** 两个 /proc 快照 → 一个 2s 采样点（CPU% / steal% 用差分，不依赖 kubelet）。 */
function procPoint(previous, current, ts) {
  const dt = (ts - previous.ts) / 1000;
  const total = current.total - previous.total;
  const idle = current.idle - previous.idle;
  const iowait = current.iowait - previous.iowait;
  const steal = current.steal - previous.steal;
  if (!(dt > 0) || !(total > 0)) return null;
  // CPU% 排除 idle 和 iowait（I/O 等待不算 CPU busy，和 kubelet 侧同步排除）。
  const busy = Math.max(0, total - idle - iowait);
  // /proc/stat 是 jiffies 差分，不是秒；有 cpuCount 时用「利用率 × 核数」，
  // 没有 cpuCount 时才退回 USER_HZ=100 的换算。
  const cpuCores = current.cpuCount ? (busy / total) * current.cpuCount : busy / 100 / dt;
  const latestSandbox = podSamples.at(-1)?.sandbox;
  return {
    ts,
    at: new Date(ts).toISOString(),
    source: 'proc',
    cpuCores,
    cpuPct: Math.min(100, Math.max(0, (busy / total) * 100)),
    cpuCount: current.cpuCount,
    memUsedBytes: current.memUsedBytes,
    memTotalBytes: current.memTotalBytes,
    memAvailableBytes: current.memAvailableBytes,
    swapUsedBytes: current.swapUsedBytes,
    swapTotalBytes: current.swapTotalBytes,
    stealPct: Math.min(100, Math.max(0, (steal / total) * 100)),
    oomKills: current.oomKills,
    sandboxRunning: latestSandbox?.running ?? null,
    sandboxPending: latestSandbox?.pending ?? null,
    sandboxTotal: latestSandbox?.total ?? null,
  };
}

async function procSampleLoop() {
  let previous = null;
  while (!STOP_SAMPLING) {
    const ts = Date.now();
    try {
      const current = readProcRaw();
      if (previous) {
        const point = procPoint(previous, current, ts);
        if (point) samples.push(point);
      }
      previous = { ...current, ts };
    } catch (e) {
      samplerError = safeError(e.message);
    }
    await sleep(CFG.sampleMs);
  }
}

async function sampleLoop({ allowKubectl = true } = {}) {
  // /proc 在 Linux 节点/容器里可用就用它（local k3d 的 kubelet 经常没有 node_* 指标）；
  // 读不到或 STRESS_NODE_PROC=0 时回退旧的 kubelet / kubectl top。
  const procAvailable = CFG.nodeProc !== '0' && procReadable();
  if (procAvailable) {
    log(`节点采样：${CFG.procStatPath}（每 ${CFG.sampleMs}ms，含 steal / swap / available）`);
    await procSampleLoop();
    return;
  }
  if (!allowKubectl) {
    samplerError = safeError(`${CFG.procStatPath} 不可用，replay 模式不访问 kubectl`);
    log(samplerError);
    return;
  }
  if (CFG.nodeProc === '1') {
    samplerError = `${CFG.procStatPath} 不可用，回退 kubelet metrics`;
    log(samplerError);
  }
  let node;
  try {
    node = await nodeName();
  } catch (e) {
    samplerError = safeError(e.message);
    return;
  }
  let previous = null;
  let useTop = false;
  while (!STOP_SAMPLING) {
    const ts = Date.now();
    try {
      if (!useTop) {
        try {
          const raw = await readNodeMetrics(node);
          if (previous) {
            const dt = (ts - previous.ts) / 1000;
            const busy = raw.busySeconds - previous.busySeconds;
            const idle = raw.idleSeconds - previous.idleSeconds;
            const cpuCores = dt > 0 ? Math.max(0, busy - idle) / dt : null;
            samples.push({
              ts,
              at: new Date(ts).toISOString(),
              source: 'kubelet',
              cpuCores,
              cpuPct: cpuCores !== null && raw.cpuCount ? (cpuCores / raw.cpuCount) * 100 : null,
              memUsedBytes: raw.memUsedBytes,
              memTotalBytes: raw.memTotalBytes,
              memAvailableBytes: raw.memAvailableBytes,
              swapUsedBytes: raw.swapUsedBytes,
              swapTotalBytes: raw.swapTotalBytes,
              stealPct: null,
              oomKills: raw.oomKills,
              sandboxRunning: podSamples.at(-1)?.sandbox?.running ?? null,
              sandboxPending: podSamples.at(-1)?.sandbox?.pending ?? null,
              sandboxTotal: podSamples.at(-1)?.sandbox?.total ?? null,
            });
          }
          previous = { ts, ...raw };
        } catch (e) {
          useTop = true;
          samplerError = safeError(`kubelet metrics 不可用，改用 kubectl top：${e.message}`);
          log(samplerError);
        }
      }
      if (useTop) {
        const top = await readTopMetrics(node);
        samples.push({
          ts, at: new Date(ts).toISOString(), source: 'top', ...top, oomKills: null,
          sandboxRunning: podSamples.at(-1)?.sandbox?.running ?? null,
          sandboxPending: podSamples.at(-1)?.sandbox?.pending ?? null,
          sandboxTotal: podSamples.at(-1)?.sandbox?.total ?? null,
        });
      }
    } catch (e) {
      samplerError = safeError(e.message);
    }
    await sleep(CFG.sampleMs);
  }
}

const podSamples = [];
const oomPods = new Set();

function inspectPods(items, namespace) {
  let running = 0;
  let pending = 0;
  let oom = 0;
  for (const pod of items) {
    const phase = pod.status?.phase;
    if (phase === 'Running') running += 1;
    else if (phase === 'Pending' || phase === 'ContainerCreating') pending += 1;
    for (const status of pod.status?.containerStatuses ?? []) {
      const terminated = status.state?.terminated?.reason;
      const last = status.lastState?.terminated?.reason;
      if (terminated === 'OOMKilled' || last === 'OOMKilled') {
        oom += 1;
        oomPods.add(`${namespace}/${pod.metadata?.name}`);
      }
    }
  }
  return { total: items.length, running, pending, oom };
}

/** Docker Engine API（unix socket）GET，自测/本地模式没 kubectl 时数沙箱容器。 */
function dockerApiJson(path) {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest({ socketPath: '/var/run/docker.sock', path, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          resolvePromise(JSON.parse(body));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.setTimeout(3_000, () => req.destroy(new Error('docker socket 超时')));
    req.on('error', reject);
    req.end();
  });
}

/** 当前运行的 fcloud 沙箱容器数：优先 Docker API，退回 docker CLI；都没有返回 null。 */
async function dockerSandboxCount() {
  try {
    const list = await dockerApiJson('/containers/json');
    if (Array.isArray(list)) {
      return list.filter((item) => (item.Names ?? []).some((name) => /fcloud-sandbox/.test(name))).length;
    }
  } catch {
    /* 没有 unix socket 时走 CLI */
  }
  try {
    const { stdout } = await execFileAsync('docker', ['ps', '--filter', 'name=fcloud-sandbox', '--format', '{{.Names}}'], {
      timeout: 5_000,
      windowsHide: true,
    });
    return stdout.split('\n').filter((line) => line.trim() !== '').length;
  } catch {
    return null;
  }
}

async function podSampleLoop({ allowKubectl = true } = {}) {
  while (!STOP_SAMPLING) {
    const ts = Date.now();
    const sandbox = allowKubectl
      ? await kubectlSafe(['get', 'pods', '-n', CFG.sandboxNamespace, '-o', 'json'])
      : { ok: false };
    const app = allowKubectl
      ? await kubectlSafe(['get', 'pods', '-n', CFG.appNamespace, '-l', 'app=worker', '-o', 'json'])
      : { ok: false };
    const entry = { ts, at: new Date(ts).toISOString(), sandbox: null, sandboxSource: null, workers: null };
    if (sandbox.ok) {
      try {
        entry.sandbox = inspectPods(JSON.parse(sandbox.stdout).items ?? [], CFG.sandboxNamespace);
        entry.sandboxSource = 'kubectl';
      } catch {
        /* 解析失败就留空 */
      }
    }
    if (!entry.sandbox && (CFG.mode !== 'existing' || CFG.dockerSandbox)) {
      const count = await dockerSandboxCount();
      if (count !== null) {
        entry.sandbox = { total: count, running: count, pending: 0, oom: 0 };
        entry.sandboxSource = 'docker';
      }
    }
    if (app.ok) {
      try {
        entry.workers = inspectPods(JSON.parse(app.stdout).items ?? [], CFG.appNamespace);
        entry.workerPods = (JSON.parse(app.stdout).items ?? []).map((p) => p.metadata?.name).filter(Boolean);
      } catch {
        /* 同上 */
      }
    }
    podSamples.push(entry);
    await sleep(Math.max(1_000, CFG.sampleMs));
  }
}

let STOP_SAMPLING = false;

// ---------------------------------------------------------------- kill worker

const events = [];

async function workerPodNames() {
  const res = await kubectlSafe(['get', 'pods', '-n', CFG.appNamespace, '-l', 'app=worker', '-o', 'json']);
  if (!res.ok) return [];
  try {
    return (JSON.parse(res.stdout).items ?? []).map((p) => p.metadata?.name).filter(Boolean);
  } catch {
    return [];
  }
}

async function captureWorkerLogs(label) {
  const pods = await workerPodNames();
  const since = new Date(EVENTS_START).toISOString().replace(/\.\d{3}Z$/, 'Z');
  for (const pod of pods) {
    const res = await kubectlSafe(['logs', '-n', CFG.appNamespace, pod, '--timestamps', `--since-time=${since}`], {
      timeout: 60_000,
    });
    if (res.ok) writeFileSync(resolve(runDir, `worker-${label}-${pod}.log`), res.stdout);
  }
  return pods;
}

let killTimer = null;

function scheduleKill() {
  if (!CFG.killWorker || CFG.killAfterMs <= 0) return;
  killTimer = setTimeout(() => {
    void (async () => {
      const pods = await captureWorkerLogs('before-kill');
      if (pods.length === 0) {
        log('到点要 kill worker，但没有找到 worker Pod，跳过');
        return;
      }
      const victim = pods[0];
      log(`kill -9 worker Pod：${victim}`);
      const res = await kubectlSafe([
        'delete', 'pod', victim, '-n', CFG.appNamespace, '--grace-period=0', '--force', '--wait=false',
      ]);
      events.push({
        type: 'worker-kill',
        at: new Date().toISOString(),
        pod: victim,
        ok: res.ok,
        error: res.ok ? null : res.error,
      });
      log(res.ok ? 'worker Pod 已强制删除（新副本由 Deployment 拉起）' : `删除失败：${res.error}`);
    })();
  }, CFG.killAfterMs);
}

// ---------------------------------------------------------------- 轮询任务

const TERMINAL = new Set(['done', 'failed', 'canceled']);

function taskDuration(task) {
  const created = task.apiCreatedAt ? Date.parse(task.apiCreatedAt) : Date.parse(task.submitAt);
  const finished = task.finishedAt ? Date.parse(task.finishedAt) : null;
  const started = task.startedAt ? Date.parse(task.startedAt) : null;
  return {
    totalMs: finished !== null && Number.isFinite(created) ? Math.max(0, finished - created) : null,
    queueMs: started !== null && Number.isFinite(created) ? Math.max(0, started - created) : null,
    runMs: started !== null && finished !== null ? Math.max(0, finished - started) : null,
  };
}

/** 把任务详情（API 或 CLI 的字段形状）合进本地任务记录。 */
function applyTaskDetail(task, detail) {
  task.status = String(detail.status ?? 'unknown');
  task.startedAt = typeof detail.startedAt === 'string' ? detail.startedAt : null;
  task.finishedAt = typeof detail.finishedAt === 'string' ? detail.finishedAt : null;
  task.attempt = typeof detail.attempt === 'number' ? detail.attempt : null;
  task.error = typeof detail.error === 'string' ? detail.error.slice(0, 500) : null;
  Object.assign(task, taskDuration(task));
}

async function pollTasks(accounts, tasks, timeoutAt) {
  const pending = new Map(tasks.filter((t) => t.taskId).map((t) => [t.taskId, t]));
  for (const task of tasks) {
    if (!task.taskId) {
      task.status = 'submit_failed';
      task.finishedAt = null;
    }
  }
  while (pending.size > 0 && Date.now() < timeoutAt) {
    if (CFG.asUser) {
      // 一次 exec 取回所有未到终态的任务（不用 Cookie，也不直连数据库；按 --user 过滤）
      const { payload } = await stressCli(['status', '--user', CFG.asUser, '--ids', [...pending.keys()].join(',')]);
      const rows = new Map((payload?.tasks ?? []).map((row) => [row.id, row]));
      for (const [taskId, task] of [...pending]) {
        const detail = rows.get(taskId);
        if (!detail || !TERMINAL.has(String(detail.status ?? 'unknown'))) continue;
        applyTaskDetail(task, detail);
        pending.delete(taskId);
      }
    } else {
      for (const [taskId, task] of [...pending]) {
        const cookie = accounts[task.accountIndex ?? 0]?.cookie;
        if (!cookie) continue;
        const res = await http(`/api/tasks/${taskId}`, { headers: { cookie } });
        if (res.status !== 200) continue;
        const detail = res.data?.task ?? {};
        if (!TERMINAL.has(String(detail.status ?? 'unknown'))) continue;
        applyTaskDetail(task, detail);
        pending.delete(taskId);
      }
    }
    if (pending.size > 0) await sleep(CFG.pollMs);
  }
  for (const task of pending.values()) {
    task.status = 'timeout';
    task.error = '等待终态超时';
    Object.assign(task, taskDuration(task));
  }
  return tasks;
}

// ---------------------------------------------------------------- heavy_wait 解析

function parseHeavyWaits(file, label) {
  const rows = [];
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return rows;
  }
  for (const line of text.split('\n')) {
    const match = /heavy_wait task=(\S+) kind=(\S+) wait_ms=(\d+) outcome=(\w+)/.exec(line);
    if (!match) continue;
    const tsMatch = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z/.exec(line);
    let at = null;
    if (tsMatch) {
      const ms = (tsMatch[2] ?? '0').slice(0, 3).padEnd(3, '0');
      at = Date.parse(`${tsMatch[1]}.${ms}Z`);
    }
    rows.push({
      taskId: match[1],
      kind: match[2],
      waitMs: Number(match[3]),
      outcome: match[4],
      at: at !== null && Number.isFinite(at) ? new Date(at).toISOString() : null,
      atMs: at,
      source: label,
    });
  }
  return rows;
}

function collectHeavyWaits() {
  const rows = [];
  const dir = runDir;
  for (const file of readdirSafe(dir)) {
    if (!file.endsWith('.log')) continue;
    rows.push(...parseHeavyWaits(resolve(dir, file), file));
  }
  rows.sort((a, b) => (a.atMs ?? 0) - (b.atMs ?? 0));
  return rows;
}

function readdirSafe(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- Redis 令牌状态

async function redisInt(expr) {
  const res = await kubectlSafe([
    'exec', '-n', CFG.appNamespace, CFG.redisPod, '--',
    'sh', '-c', `redis-cli --no-auth-warning -a "$REDIS_PASSWORD" ${expr}`,
  ]);
  if (!res.ok) return { ok: false, error: res.error };
  const n = Number(res.stdout.trim());
  return { ok: true, value: Number.isFinite(n) ? n : null };
}

async function tokenState() {
  const [leases, queue, alive] = await Promise.all([
    redisInt('ZCARD heavy:leases'),
    redisInt('ZCARD heavy:queue'),
    kubectlSafe([
      'exec', '-n', CFG.appNamespace, CFG.redisPod, '--',
      'sh', '-c', 'redis-cli --no-auth-warning -a "$REDIS_PASSWORD" --scan --pattern \'heavy:alive:*\' | wc -l',
    ]),
  ]);
  return {
    leases: leases.ok ? leases.value : null,
    queue: queue.ok ? queue.value : null,
    aliveKeys: alive.ok ? Number(alive.stdout.trim()) : null,
    errors: [leases, queue].filter((r) => !r.ok).map((r) => r.error),
  };
}

// ---------------------------------------------------------------- 主流程

let EVENTS_START = Date.now();

/**
 * 把一次运行的原始数据汇总成 report.json 的 summary。
 * 正常跑和 --from-report 重算共用，避免两份口径漂移。
 */
function buildSummary({
  tasks,
  heavyWaits,
  samples,
  podSamples,
  events,
  tokens,
  probe,
  startedAt,
  finishedAt,
  firstSubmitAt,
  samplerErrorValue,
  oomPodsSet,
  config,
  runId,
  mode,
  killWorker,
  sweepProbe,
  correctnessOverride = null,
}) {
  const done = tasks.filter((t) => t.status === 'done');
  const failed = tasks.filter((t) => t.status === 'failed');
  const canceled = tasks.filter((t) => t.status === 'canceled');
  const timedOut = tasks.filter((t) => t.status === 'timeout');
  const submitFailedTasks = tasks.filter((t) => t.status === 'submit_failed');
  const videos = tasks.filter((t) => t.type === 'video');
  const lastFinish = tasks.map((t) => (t.finishedAt ? Date.parse(t.finishedAt) : null)).filter(Number.isFinite).sort((a, b) => a - b).at(-1);
  const elapsedMin = firstSubmitAt && lastFinish ? Math.max(0.001, (lastFinish - firstSubmitAt) / 60_000) : null;
  const totals = tasks.map((t) => t.totalMs).filter((v) => typeof v === 'number');
  // wall = startedAt → finishedAt（任务真正在 worker 上跑的时长，不含排队）。
  const walls = tasks.map((t) => {
    if (typeof t.runMs === 'number') return t.runMs;
    const started = t.startedAt ? Date.parse(t.startedAt) : null;
    const finished = t.finishedAt ? Date.parse(t.finishedAt) : null;
    return started !== null && finished !== null && Number.isFinite(started) && Number.isFinite(finished)
      ? Math.max(0, finished - started)
      : null;
  }).filter((v) => typeof v === 'number');
  const waits = heavyWaits.map((row) => row.waitMs);
  const degraded = heavyWaits.filter((row) => row.outcome !== 'acquired');
  const cpuPoints = samples.filter((s) => typeof s.cpuPct === 'number');
  const memPoints = samples.filter((s) => typeof s.memUsedBytes === 'number');
  const availPoints = samples.map((s) => s.memAvailableBytes).filter((v) => typeof v === 'number');
  const swapPoints = samples.map((s) => s.swapUsedBytes).filter((v) => typeof v === 'number');
  const stealPoints = samples.map((s) => s.stealPct).filter((v) => typeof v === 'number');
  const sandboxPoints = podSamples.map((s) => s.sandbox?.running).filter((v) => typeof v === 'number');
  const sandboxSources = [...new Set(podSamples.map((s) => s.sandboxSource).filter(Boolean))];
  const degradedCpu = degraded.map((row) => {
    const point = row.atMs !== null ? nearest(row.atMs, samples, 'ts') : null;
    return point && row.atMs !== null && Math.abs(point.ts - row.atMs) <= CFG.sampleMs * 3 ? point.cpuPct : null;
  }).filter((v) => typeof v === 'number');
  const oomFromTasks = tasks.filter((t) => /oom|137|killed/i.test(t.error ?? '')).length;
  const oomCounterDelta = (() => {
    const first = samples.find((s) => typeof s.oomKills === 'number');
    const last = [...samples].reverse().find((s) => typeof s.oomKills === 'number');
    return first && last ? last.oomKills - first.oomKills : null;
  })();
  const workerKills = events.filter((e) => e.type === 'worker-kill');
  const workerRestarts = podSamples.reduce((max, sample) => Math.max(max, sample.workers?.oom ?? 0), 0);
  const failedTotal = failed.length + timedOut.length + submitFailedTasks.length;

  return {
    runId,
    mode,
    startedAt,
    finishedAt,
    config: config ?? {
      baseUrl: CFG.baseUrl,
      tasks: CFG.tasks,
      mix: CFG.mix,
      concurrency: CFG.concurrency,
      cap: CFG.cap,
      heavy: CFG.heavy,
      tokensTotal: CFG.tokensTotal,
      // --as-user：提交方式（空 = 老的账号池 / Cookie 路径）
      asUser: CFG.asUser,
      renderMemory: CFG.renderMemory,
      videoFrames: CFG.videoFrames,
      killAfterMs: CFG.killAfterMs,
      leaseMs: CFG.leaseMs,
      queueAliveMs: CFG.queueAliveMs,
    },
    counts: {
      submitted: tasks.length,
      done: done.length,
      failed: failed.length,
      failedTotal,
      canceled: canceled.length,
      timeout: timedOut.length,
      submitFailed: submitFailedTasks.length,
      videos: videos.length,
      videosDone: videos.filter((t) => t.status === 'done').length,
      failedRate: tasks.length > 0 ? failedTotal / tasks.length : null,
    },
    durations: {
      // 老字段保持（created → finished，含排队）；wallP* 是 started → finished。
      p50Ms: pct(totals, 50),
      p90Ms: pct(totals, 90),
      totalP95Ms: pct(totals, 95),
      avgMs: avg(totals),
      maxMs: totals.length > 0 ? Math.max(...totals) : null,
      wallP50Ms: pct(walls, 50),
      wallP95Ms: pct(walls, 95),
      wallAvgMs: avg(walls),
      wallMaxMs: walls.length > 0 ? Math.max(...walls) : null,
    },
    throughputPerMin: elapsedMin && done.length > 0 ? done.length / elapsedMin : null,
    heavy: {
      total: heavyWaits.length,
      avgWaitMs: avg(waits),
      p90WaitMs: pct(waits, 90),
      maxWaitMs: waits.length > 0 ? Math.max(...waits) : null,
      degradedCount: degraded.length,
      degradedCpuPctPeak: degradedCpu.length > 0 ? Math.max(...degradedCpu) : null,
      degradedRows: degraded.map((row) => {
        const point = row.atMs !== null ? nearest(row.atMs, samples, 'ts') : null;
        return {
          ...row,
          // 只接受时间窗内的采样：replay 旧报告的 heavy_wait 时间戳和实时采样对不上，
          // 不能拿当前 CPU 硬贴到历史降级行上。
          cpuPct: point && Math.abs(point.ts - row.atMs) <= CFG.sampleMs * 3 ? point.cpuPct : null,
        };
      }),
    },
    node: {
      sources: [...new Set(samples.map((s) => s.source).filter(Boolean))],
      cpuPctPeak: cpuPoints.length > 0 ? Math.max(...cpuPoints.map((s) => s.cpuPct)) : null,
      cpuPctAvg: avg(cpuPoints.map((s) => s.cpuPct)),
      memUsedPeakBytes: memPoints.length > 0 ? Math.max(...memPoints.map((s) => s.memUsedBytes)) : null,
      memUsedAvgBytes: avg(memPoints.map((s) => s.memUsedBytes)),
      memTotalBytes: memPoints.at(-1)?.memTotalBytes ?? null,
      memAvailableMinBytes: availPoints.length > 0 ? Math.min(...availPoints) : null,
      memAvailableAvgBytes: avg(availPoints),
      swapUsedPeakBytes: swapPoints.length > 0 ? Math.max(...swapPoints) : null,
      swapTotalBytes: samples.map((s) => s.swapTotalBytes).filter((v) => typeof v === 'number').at(-1) ?? null,
      stealPctPeak: stealPoints.length > 0 ? Math.max(...stealPoints) : null,
      stealPctAvg: avg(stealPoints),
      stealPctP95: pct(stealPoints, 95),
      sandboxPeak: sandboxPoints.length > 0 ? Math.max(...sandboxPoints) : null,
      sandboxAvg: avg(sandboxPoints),
      sandboxSampleCount: sandboxPoints.length,
      sandboxSources,
      oomCounterDelta,
      oomPods: [...oomPodsSet],
      workerOomRestarts: workerRestarts,
      sampleCount: samples.length,
      samplerError: samplerErrorValue === null || samplerErrorValue === undefined ? null : safeError(samplerErrorValue),
    },
    oom: {
      pods: [...oomPodsSet],
      taskErrors: oomFromTasks,
      nodeOomDelta: oomCounterDelta,
    },
    worker: {
      kills: workerKills,
      finalPods: podSamples.at(-1)?.workerPods ?? [],
    },
    tokensAtEnd: tokens,
    sweepProbe: probe
      ? { taskId: probe.taskId, status: probe.status ?? null, error: probe.error ?? null }
      : null,
    correctness: correctnessOverride ?? {
      allTerminal: timedOut.length === 0 && submitFailedTasks.length === 0,
      videosNotStarved: videos.length > 0 && videos.every((t) => t.status === 'done'),
      tokensReleased: tokens.leases === 0 && tokens.queue === 0,
      // kill 之后必须看到 worker 副本重新出现，且任务没有超时卡死
      killRecovered: !killWorker || (
        workerKills.some((e) => e.ok) &&
        (podSamples.at(-1)?.workers?.total ?? 0) > 0 &&
        timedOut.length === 0
      ),
      sweepProbeOk: !sweepProbe || probe?.status === 'done',
    },
  };
}

/**
 * --from-report：用一份已有压测报告的任务 / 令牌数据重算 summary，同时用当前节点采样器
 * 再采一小段窗口（默认 8s，每 2s 一点）。这样可以在不重跑压测、不碰生产的情况下
 * 验证新的 /proc 采样和 report 字段。
 */
async function replayMain() {
  let old;
  try {
    old = JSON.parse(readFileSync(resolve(CFG.fromReport), 'utf8'));
  } catch (e) {
    fail(`读不了 --from-report 文件：${e.message}`);
  }
  if (!Array.isArray(old.tasks) || old.tasks.length === 0) fail('--from-report 里的 tasks[] 为空');
  const tasks = old.tasks.map((task) => ({ ...task }));
  const heavyWaits = Array.isArray(old.heavyWaits) ? old.heavyWaits : [];
  const tokens = old.tokensAtEnd ?? { leases: null, queue: null, aliveKeys: null };
  const probe = old.sweepProbe ?? null;
  const events = Array.isArray(old.events) ? old.events : [];
  const oldSummary = old.summary ?? {};
  const oldMode = (oldSummary.mode ?? 'replay').replace(/(?:-replay)+$/, '');
  const replayOomPods = new Set([...(oldSummary.node?.oomPods ?? []), ...oomPods]);
  const firstSubmitAt = tasks
    .map((task) => Date.parse(task.submitAt))
    .filter(Number.isFinite)
    .sort((a, b) => a - b)[0];
  EVENTS_START = Date.parse(oldSummary.startedAt) || Date.now();

  log(`replay：${CFG.fromReport}（${tasks.length} 个任务，原始 run=${oldSummary.runId ?? '—'}）`);
  log(`采样窗口 ${CFG.replayMs}ms，节点源 node-proc=${CFG.nodeProc}（沙箱数 kubectl / Docker）`);
  if (!CFG.skipMetrics) {
    // replay 不主动访问 kubectl / 集群；有 Docker socket 就用它数沙箱。
    void sampleLoop({ allowKubectl: false });
    void podSampleLoop({ allowKubectl: false });
  }
  await sleep(CFG.replayMs);
  STOP_SAMPLING = true;
  await sleep(Math.min(1_000, CFG.sampleMs));

  const summary = buildSummary({
    tasks,
    heavyWaits,
    samples,
    podSamples,
    events,
    tokens,
    probe,
    startedAt: oldSummary.startedAt ?? new Date(EVENTS_START).toISOString(),
    finishedAt: oldSummary.finishedAt ?? new Date().toISOString(),
    firstSubmitAt,
    samplerErrorValue: samplerError,
    oomPodsSet: replayOomPods,
    config: oldSummary.config ?? null,
    runId: CFG.runId,
    mode: `${oldMode}-replay`,
    killWorker: false,
    sweepProbe: false,
    correctnessOverride: oldSummary.correctness ?? null,
  });
  const report = {
    summary,
    tasks,
    heavyWaits,
    samples,
    podSamples,
    events,
    replay: {
      source: CFG.fromReport,
      originalRunId: oldSummary.runId ?? null,
      sampledAt: new Date().toISOString(),
      note: 'tasks/heavyWaits/tokens 来自已有报告；node/sandbox 采样是本机新采的窗口',
    },
  };
  const outJson = resolve(runDir, 'report.json');
  if (resolve(CFG.fromReport) === outJson) fail('--from-report 与输出路径相同，拒绝覆盖源报告');
  writeFileSync(outJson, JSON.stringify(report, null, 2));
  writeFileSync(resolve(runDir, 'report.md'), markdown(report));
  log(`replay 报告：${resolve(runDir, 'report.json')}`);
  log(
    `replay 摘要：done=${summary.counts.done} failedTotal=${summary.counts.failedTotal} ` +
    `wallP50=${fmtMs(summary.durations.wallP50Ms)} wallP95=${fmtMs(summary.durations.wallP95Ms)} ` +
    `cpuPeak=${summary.node.cpuPctPeak ?? '—'} memPeak=${fmtBytes(summary.node.memUsedPeakBytes)} ` +
    `availMin=${fmtBytes(summary.node.memAvailableMinBytes)} swapPeak=${fmtBytes(summary.node.swapUsedPeakBytes)} ` +
    `stealPeak=${summary.node.stealPctPeak === null ? '—' : `${summary.node.stealPctPeak.toFixed(2)}%`} ` +
    `sandboxPeak=${summary.node.sandboxPeak ?? '—'} samples=${summary.node.sampleCount}`,
  );
}

async function main() {
  if (CFG.dryRun) {
    // 只生成计划：不登录、不建会话、不提交、不采样、不写报告目录。
    const batch = buildBatch();
    const maxPer = Math.max(1, CFG.maxRunningPerUser);
    const needed = Math.max(1, Math.ceil(batch.length / maxPer));
    const planned = CFG.asUser ? 1 : (Number(process.env.STRESS_ACCOUNT_COUNT) || needed);
    if (!CFG.asUser && planned < needed) {
      console.log(`[dry-run] 警告：账号数 ${planned} 少于需要的 ${needed}（每个账号最多 ${maxPer} 个进行中任务）`);
    }
    for (const [index, item] of batch.entries()) {
      const slot = index % planned;
      console.log(`[dry-run]   #${item.index} ${item.type} → 账号 ${slot + 1}/${planned}：${item.prompt}`);
    }
    console.log(
      `[dry-run] 共 ${batch.length} 个任务；提交并发 ${CFG.concurrency}；` +
      `kill-after=${CFG.killAfterMs}ms；清扫探针=${CFG.sweepProbe ? '开' : '关'}；` +
      (CFG.asUser
        ? `提交方式=--as-user ${CFG.asUser}（kubectl exec ${CFG.apiTarget}，不登录、不需要密码）`
        : `账号 ${planned} 个（每个最多 ${maxPer} 个进行中）`),
    );
    if (CFG.asUser) {
      console.log(
        `[dry-run] --as-user 前提：该用户的 max_running ≥ ${batch.length}、submits_per_minute ≥ ${batch.length}` +
        '（准入统计的是该用户 queued/running/verifying 的累计任务数，一批任务会同时存在；后台「用户」页可改）',
      );
    }
    return;
  }

  if (CFG.fromReport) {
    await replayMain();
    return;
  }

  EVENTS_START = Date.now();
  log(`run=${CFG.runId} mode=${CFG.mode} cap=${CFG.cap} heavy=${CFG.heavy} tokens_total=${CFG.tokensTotal || '—'} tasks=${CFG.tasks} concurrency=${CFG.concurrency}${CFG.asUser ? ` as_user=${CFG.asUser}` : ''}`);

  const health = await http('/healthz').catch((e) => ({ status: 0, data: e.message }));
  if (health.status !== 200) fail(`api 不可用（${CFG.baseUrl}/healthz → ${health.status}）`);

  await ensureStressCli();

  const accounts = await prepareAccounts();

  const batch = buildBatch();
  const maxPer = Math.max(1, CFG.maxRunningPerUser);
  const neededAccounts = Math.max(1, Math.ceil(batch.length / maxPer));
  if (!CFG.asUser && accounts.length < neededAccounts) {
    fail(`需要至少 ${neededAccounts} 个账号（每个账号最多 ${maxPer} 个进行中任务），当前只有 ${accounts.length} 个。` +
      '本地脚本会自动创建；线上请用 --accounts-file 提供足够账号，或用 --as-user <email> 走单账号（按用户限制覆盖后）。');
  }
  batch.forEach((item, index) => {
    item.accountIndex = index % accounts.length;
    item.accountEmail = accounts[item.accountIndex].email;
  });
  log(`任务批次：${batch.map((t) => `${t.index}:${t.type}`).join(' ')}（${CFG.asUser ? `--as-user ${CFG.asUser}` : `账号 ${accounts.length} 个`}）`);
  if (CFG.asUser) {
    // 单账号压测的前提：两项覆盖都要 ≥ 任务总数（准入统计的是该用户累计的活动任务，不是同时提交数）。
    log(
      `--as-user 前提：该用户的 max_running ≥ ${batch.length}、submits_per_minute ≥ ${batch.length} ` +
      '（后台「用户」页可改；默认 2 / 6，不改会大量 429）',
    );
  }

  if (!CFG.skipMetrics) {
    void sampleLoop();
    void podSampleLoop();
  }
  scheduleKill();

  const submitted = [];
  for (let i = 0; i < batch.length; i += CFG.concurrency) {
    const chunk = batch.slice(i, i + CFG.concurrency);
    const results = await Promise.all(chunk.map((item) => submit(accounts[item.accountIndex], item)));
    submitted.push(...results);
    log(`已提交 ${submitted.length}/${batch.length}`);
  }
  const firstSubmitAt = submitted.map((t) => Date.parse(t.submitAt)).filter(Number.isFinite).sort((a, b) => a - b)[0];
  const submitFailed = submitted.filter((t) => !t.taskId).length;
  if (submitFailed > 0) log(`有 ${submitFailed} 个任务提交失败`);

  const timeoutAt = Date.now() + CFG.timeoutMs;
  const tasks = await pollTasks(accounts, submitted, timeoutAt);
  const terminalAt = Date.now();

  if (killTimer) clearTimeout(killTimer);
  STOP_SAMPLING = true;
  await sleep(Math.min(1_000, CFG.sampleMs));

  // 等 TTL，发一个探针任务触发「过期租约 / 僵尸队首」清理，再读 Redis。
  let probe = null;
  if (CFG.sweepProbe) {
    const waitMs = Math.max(CFG.leaseMs, CFG.queueAliveMs) + 3_000;
    log(`等 ${Math.round(waitMs / 1000)}s 让被杀 worker 的租约 / 排队过期，再发清扫探针`);
    await sleep(waitMs);
    const probeBatch = [{
      index: 900,
      type: 'site',
      prompt: '[stress:site:900] 清扫探针（验证过期租约 / 僵尸队首被回收）',
      accountIndex: 0,
      accountEmail: accounts[0].email,
    }];
    probe = await submit(accounts[0], probeBatch[0]);
    if (probe.taskId) {
      await pollTasks(accounts, [probe], Date.now() + 5 * 60_000);
    }
    log(`清扫探针：${probe.status ?? 'unknown'}`);
  }

  const tokens = await tokenState();
  await captureWorkerLogs('after-run');
  const heavyWaits = collectHeavyWaits();

  const summary = buildSummary({
    tasks, heavyWaits, samples, podSamples, events, tokens, probe,
    startedAt: new Date(EVENTS_START).toISOString(),
    finishedAt: new Date().toISOString(),
    firstSubmitAt,
    samplerErrorValue: samplerError,
    oomPodsSet: oomPods,
    config: null,
    runId: CFG.runId,
    mode: CFG.mode,
    killWorker: CFG.killWorker,
    sweepProbe: CFG.sweepProbe,
  });

  const report = {
    summary,
    tasks,
    heavyWaits,
    samples,
    podSamples,
    events,
  };
  writeFileSync(resolve(runDir, 'report.json'), JSON.stringify(report, null, 2));
  writeFileSync(resolve(runDir, 'report.md'), markdown(report));
  writeFileSync(resolve(runDir, 'fake-llm-stats.json'), JSON.stringify(await fakeStats(), null, 2));

  log(`报告：${resolve(runDir, 'report.md')}`);
  log(`JSON：${resolve(runDir, 'report.json')}`);
  const checks = summary.correctness;
  const passed = Object.values(checks).every(Boolean);
  log(`正确性检查：${passed ? '通过' : '未通过'} ${JSON.stringify(checks)}`);
  if (!passed) process.exitCode = 1;
}

async function fakeStats() {
  try {
    const res = await fetch(process.env.STRESS_FAKE_LLM_URL ? `${process.env.STRESS_FAKE_LLM_URL}/stats` : '', {
      signal: AbortSignal.timeout(3_000),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

function markdown(report) {
  const s = report.summary;
  const lines = [];
  lines.push(`# 重活令牌压测报告 \`${s.runId}\``);
  lines.push('');
  lines.push(`- 模式：${s.mode}；开始 ${s.startedAt}；结束 ${s.finishedAt}`);
  lines.push(`- 配置：cap=${s.config.cap}，heavy=${s.config.heavy}（HEAVY_TOKENS_TOTAL=${s.config.tokensTotal ?? '—'}），并发=${s.config.concurrency}，任务=${s.config.tasks}（${s.config.mix}）${s.config.asUser ? `，提交方式=--as-user ${s.config.asUser}` : ''}`);
  if (report.replay) {
    lines.push(`- replay：源 run \`${report.replay.originalRunId ?? '—'}\`，本次采样 ${report.replay.sampledAt}`);
  }
  lines.push('');
  lines.push('## 摘要');
  lines.push('');
  lines.push('| 指标 | 值 |');
  lines.push('|---|---|');
  lines.push(`| 提交 / 完成 / 失败 / 超时 | ${s.counts.submitted} / ${s.counts.done} / ${s.counts.failed} / ${s.counts.timeout} |`);
  lines.push(`| 失败数（failed / timeout / 提交失败 / 合计） | ${s.counts.failed} / ${s.counts.timeout} / ${s.counts.submitFailed} / ${s.counts.failedTotal} |`);
  lines.push(`| 失败率 | ${s.counts.failedRate === null ? '—' : `${(s.counts.failedRate * 100).toFixed(1)}%`} |`);
  lines.push(`| 吞吐（完成/分钟） | ${s.throughputPerMin === null ? '—' : s.throughputPerMin.toFixed(2)} |`);
  lines.push(`| 总耗时 P50 / P90 / P95 | ${fmtMs(s.durations.p50Ms)} / ${fmtMs(s.durations.p90Ms)} / ${fmtMs(s.durations.totalP95Ms)} |`);
  lines.push(`| wall P50 / P95（执行段） | ${fmtMs(s.durations.wallP50Ms)} / ${fmtMs(s.durations.wallP95Ms)} |`);
  lines.push(`| 重活次数 / 平均排队 / P90 排队 | ${s.heavy.total} / ${fmtMs(s.heavy.avgWaitMs)} / ${fmtMs(s.heavy.p90WaitMs)} |`);
  lines.push(`| 降级执行次数 | ${s.heavy.degradedCount}${s.heavy.degradedCpuPctPeak === null ? '' : `（降级时刻 CPU 峰值 ${s.heavy.degradedCpuPctPeak.toFixed(0)}%）`} |`);
  lines.push(`| 节点 CPU 峰值 / 平均 | ${s.node.cpuPctPeak === null ? '—' : `${s.node.cpuPctPeak.toFixed(0)}%`} / ${s.node.cpuPctAvg === null ? '—' : `${s.node.cpuPctAvg.toFixed(0)}%`} |`);
  lines.push(`| 节点内存峰值 / 总量 | ${fmtBytes(s.node.memUsedPeakBytes)} / ${fmtBytes(s.node.memTotalBytes)} |`);
  lines.push(`| 节点可用内存最低 / 平均 | ${fmtBytes(s.node.memAvailableMinBytes)} / ${fmtBytes(s.node.memAvailableAvgBytes)} |`);
  lines.push(`| 节点 swap 峰值 | ${fmtBytes(s.node.swapUsedPeakBytes)} / ${fmtBytes(s.node.swapTotalBytes)} |`);
  lines.push(`| 节点 steal 峰值 / 平均 | ${s.node.stealPctPeak === null ? '—' : `${s.node.stealPctPeak.toFixed(2)}%`} / ${s.node.stealPctAvg === null ? '—' : `${s.node.stealPctAvg.toFixed(2)}%`} |`);
  lines.push(`| 沙箱数峰值 / 平均 | ${s.node.sandboxPeak ?? '—'} / ${s.node.sandboxAvg === null ? '—' : s.node.sandboxAvg.toFixed(2)}（来源 ${s.node.sandboxSources.length > 0 ? s.node.sandboxSources.join(' / ') : '—'}） |`);
  lines.push(`| 节点采样源 / 采样点 | ${s.node.sources.length > 0 ? s.node.sources.join(' / ') : '—'} / ${s.node.sampleCount} |`);
  lines.push(`| OOM（Pod / 任务错误 / 节点计数） | ${s.oom.pods.length} / ${s.oom.taskErrors} / ${s.oom.nodeOomDelta ?? '—'} |`);
  lines.push(`| 结束令牌状态 | leases=${s.tokensAtEnd.leases ?? '—'}，queue=${s.tokensAtEnd.queue ?? '—'}，alive=${s.tokensAtEnd.aliveKeys ?? '—'} |`);
  lines.push('');
  lines.push('## 正确性检查');
  lines.push('');
  for (const [name, ok] of Object.entries(s.correctness)) lines.push(`- ${ok ? '✅' : '❌'} ${name}`);
  lines.push('');
  if (s.worker.kills.length > 0) {
    lines.push('## worker kill');
    lines.push('');
    for (const kill of s.worker.kills) lines.push(`- ${kill.at} 强制删除 \`${kill.pod}\`（${kill.ok ? '成功' : `失败：${kill.error}`}）`);
    lines.push('');
  }
  lines.push('## 每任务');
  lines.push('');
  lines.push('| # | 类型 | 状态 | 排队 | 执行 | 总耗时 | attempt | 错误 |');
  lines.push('|---|---|---|---|---|---|---|---|');
  for (const t of report.tasks) {
    lines.push(`| ${t.index} | ${t.type} | ${t.status} | ${fmtMs(t.queueMs)} | ${fmtMs(t.runMs)} | ${fmtMs(t.totalMs)} | ${t.attempt ?? '—'} | ${(t.error ?? '').replace(/\|/g, '\\|').slice(0, 80)} |`);
  }
  lines.push('');
  if (report.heavyWaits.length > 0) {
    lines.push('## 重活排队（worker 日志 heavy_wait）');
    lines.push('');
    lines.push('| 时间 | task | kind | 排队 | 结果 |');
    lines.push('|---|---|---|---|---|');
    for (const row of report.heavyWaits) {
      lines.push(`| ${row.at ?? '—'} | ${row.taskId} | ${row.kind} | ${fmtMs(row.waitMs)} | ${row.outcome} |`);
    }
    lines.push('');
  }
  if (s.heavy.degradedRows.length > 0) {
    lines.push('## 降级时刻');
    lines.push('');
    lines.push('| 时间 | task | kind | 排队 | 当时 CPU |');
    lines.push('|---|---|---|---|---|');
    for (const row of s.heavy.degradedRows) {
      lines.push(`| ${row.at ?? '—'} | ${row.taskId} | ${row.kind} | ${fmtMs(row.waitMs)} | ${row.cpuPct === null ? '—' : `${row.cpuPct.toFixed(0)}%`} |`);
    }
    lines.push('');
  }
  lines.push('## 节点采样（摘要）');
  lines.push('');
  const points = report.samples;
  if (points.length === 0) {
    lines.push(s.node.samplerError ?? '没有采到节点指标');
  } else {
    lines.push(`共 ${points.length} 个采样点，来源 ${[...new Set(points.map((p) => p.source))].join(' / ')}。`);
    lines.push('');
    lines.push('| 指标 | 最小 | 平均 | P90 | 最大 |');
    lines.push('|---|---|---|---|---|');
    const cpu = points.map((p) => p.cpuPct).filter((v) => typeof v === 'number');
    const mem = points.map((p) => p.memUsedBytes).filter((v) => typeof v === 'number');
    const avail = points.map((p) => p.memAvailableBytes).filter((v) => typeof v === 'number');
    const swap = points.map((p) => p.swapUsedBytes).filter((v) => typeof v === 'number');
    const steal = points.map((p) => p.stealPct).filter((v) => typeof v === 'number');
    lines.push(`| CPU% | ${pct(cpu, 0)?.toFixed(1) ?? '—'} | ${avg(cpu)?.toFixed(1) ?? '—'} | ${pct(cpu, 90)?.toFixed(1) ?? '—'} | ${pct(cpu, 100)?.toFixed(1) ?? '—'} |`);
    lines.push(`| 内存 | ${fmtBytes(pct(mem, 0))} | ${fmtBytes(avg(mem))} | ${fmtBytes(pct(mem, 90))} | ${fmtBytes(pct(mem, 100))} |`);
    lines.push(`| 可用内存 | ${fmtBytes(pct(avail, 0))} | ${fmtBytes(avg(avail))} | ${fmtBytes(pct(avail, 90))} | ${fmtBytes(pct(avail, 100))} |`);
    lines.push(`| swap | ${fmtBytes(pct(swap, 0))} | ${fmtBytes(avg(swap))} | ${fmtBytes(pct(swap, 90))} | ${fmtBytes(pct(swap, 100))} |`);
    lines.push(`| steal% | ${pct(steal, 0)?.toFixed(2) ?? '—'} | ${avg(steal)?.toFixed(2) ?? '—'} | ${pct(steal, 90)?.toFixed(2) ?? '—'} | ${pct(steal, 100)?.toFixed(2) ?? '—'} |`);
  }
  lines.push('');
  lines.push('> 本报告是本地正确性验证；吞吐 / 内存绝对值不代表线上容量，容量请用同一脚本在线上节点跑。');
  lines.push('');
  return lines.join('\n');
}

main().catch((error) => {
  console.error(`[stress] 失败：${error.stack ?? error.message}`);
  process.exitCode = 1;
});
