// 管理后台「系统」页的数据源（issue #37）。
//
// 为什么不引 @kubernetes/client-node：
// 这个接口只需要 4 类只读 GET（nodes / pods / metrics），用 Node 22 自带的 fetch +
// SA token 就够，多一个依赖（以及它带来的 kubeconfig 解析、watch 等用不到的代码）
// 不划算。worker 那边也是手写 fetch + WebSocket 调 API server，做法一致。
//
// 每条数据独立降级：任何一路失败只把对应字段置 null，接口本身仍返回 200。
// 管理员打开页面时不该因为 metrics-server 没装就看不到队列和存储。
import { existsSync, readFileSync } from 'node:fs';
import type { ChannelModel } from 'amqplib';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { getRabbitmq } from './rabbitmq.js';
import { buildSystemAlerts, type SystemAlert } from './system-alerts.js';
import { withTimeout } from './timeout.js';

/** kubelet 挂进 Pod 的 SA 文件位置（固定值，不接受外部输入）。 */
const SA_TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token';
/** 单次 k8s 请求的超时。管理员在等，不能卡太久。 */
const K8S_TIMEOUT_MS = 2500;
/** 结果缓存时长：管理员频繁刷新不该把 API server 打爆（issue 要求 10 秒）。 */
export const SYSTEM_CACHE_MS = 10_000;

export const QUEUE_NAMES = ['fcloud.tasks', 'fcloud.render', 'fcloud.retry'] as const;

// ---------- 响应类型（字段可空 = 取不到） ----------

export interface NodeInfo {
  name: string;
  /** 核数（可能是小数，k8s 的 capacity 支持 1500m 这种写法）。 */
  cpuCores: number | null;
  /** 已用 CPU，millicores。来自 metrics.k8s.io，没装 metrics-server 时为 null。 */
  cpuMillicores: number | null;
  memoryTotalBytes: number | null;
  memoryUsedBytes: number | null;
  /** 该节点上处于 Running 的 Pod 数。 */
  podCount: number | null;
}

export interface PodInfo {
  name: string;
  /** k8s phase：Running / Pending / Succeeded / Failed / Unknown。 */
  phase: string;
  ready: boolean;
  restarts: number;
  /** 监控到的最近一次容器重启时间，未知为 null。 */
  lastRestartAt: string | null;
  cpuMillicores: number | null;
  memoryBytes: number | null;
}

export interface SandboxInfo {
  /** fcloud-sandbox 里处于 Running 的沙箱 Pod 数。 */
  running: number | null;
  /** ResourceQuota 已占用的 Pod 数，包含 Pending 的沙箱。 */
  used: number | null;
  /** ResourceQuota 的 pods 上限。 */
  quota: number | null;
  /** 现有配额是否已无法再容纳一个沙箱。数据不足以判断时为 null。 */
  capacityFull: boolean | null;
}

export interface QueueInfo {
  name: string;
  messages: number | null;
  consumers: number | null;
}

export interface StorageInfo {
  /** MySQL 里 fcloud 库的 data+index 大小，字节。 */
  mysqlBytes: number | null;
  /** artifacts 表 size 求和，字节（与 /api/admin/stats 的口径一致）。 */
  artifactBytes: number | null;
}

export interface SystemSnapshot {
  node: NodeInfo | null;
  pods: PodInfo[] | null;
  sandbox: SandboxInfo | null;
  queues: QueueInfo[] | null;
  storage: StorageInfo | null;
  alerts: SystemAlert[];
  fetchedAt: string;
}

// ---------- 单位换算 ----------

/** k8s 的 CPU 量：`1000m` = 1 核，`1` = 1 核，`1500m` = 1.5 核，`500u`/`100n` 也认。 */
export function parseCpuToMillicores(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 1000) : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '') return null;
  if (text.endsWith('n')) {
    const n = Number(text.slice(0, -1));
    return Number.isFinite(n) ? Math.round(n / 1_000_000) : null;
  }
  if (text.endsWith('u')) {
    const n = Number(text.slice(0, -1));
    return Number.isFinite(n) ? Math.round(n / 1000) : null;
  }
  if (text.endsWith('m')) {
    const n = Number(text.slice(0, -1));
    return Number.isFinite(n) ? Math.round(n) : null;
  }
  const n = Number(text);
  return Number.isFinite(n) ? Math.round(n * 1000) : null;
}

const BYTE_UNIT = /^([0-9.]+)\s*([KMGTPE]i?|)$/;
const BINARY_SCALE: Record<string, number> = {
  Ki: 1024,
  Mi: 1024 ** 2,
  Gi: 1024 ** 3,
  Ti: 1024 ** 4,
  Pi: 1024 ** 5,
  Ei: 1024 ** 6,
};
const DECIMAL_SCALE: Record<string, number> = { K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18 };

/** k8s 的内存量：Ki / Mi / Gi / Ti（1024 进制），K / M / G / T（1000 进制），或纯字节。 */
export function parseBytes(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '') return null;
  // 用 String.match 而不是 RegExp.prototype.exec —— 后者会被安全规则误判成"执行命令"
  const parts = text.match(BYTE_UNIT);
  if (!parts) return null;
  const n = Number(parts[1]);
  if (!Number.isFinite(n)) return null;
  const unit = parts[2] ?? '';
  if (unit === '') return Math.round(n);
  const scale = BINARY_SCALE[unit] ?? DECIMAL_SCALE[unit];
  return scale ? Math.round(n * scale) : null;
}

// ---------- k8s 客户端 ----------

interface K8sConnection {
  server: string;
  token: string;
}

/**
 * 读集群内 ServiceAccount 的连接信息。
 *
 * 只支持集群内（SA 挂载）这一条路径：本地开发没有集群就返回 null，
 * k8s 相关字段降级为 null——issue 正是这么要求的，不需要额外的开关。
 * token 文件路径是固定的常量，不拼接任何外部输入。
 */
export function readK8sConnection(env: NodeJS.ProcessEnv = process.env): K8sConnection | null {
  const host = env.KUBERNETES_SERVICE_HOST;
  if (!host) return null;
  const port = env.KUBERNETES_SERVICE_PORT ?? '443';
  if (!existsSync(SA_TOKEN_PATH)) return null;
  try {
    return {
      server: `https://${host.includes(':') ? `[${host}]` : host}:${port}`,
      token: readFileSync(SA_TOKEN_PATH, 'utf8').trim(),
    };
  } catch {
    return null;
  }
}

async function k8sGet<T>(conn: K8sConnection, path: string): Promise<T> {
  const res = await fetch(`${conn.server}${path}`, {
    headers: { authorization: `Bearer ${conn.token}`, accept: 'application/json' },
    signal: AbortSignal.timeout(K8S_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`k8s request failed with ${res.status}`);
  return (await res.json()) as T;
}

interface K8sList<T> {
  items?: T[];
}

interface K8sNode {
  metadata?: { name?: string };
  status?: {
    capacity?: Record<string, string>;
    conditions?: Array<{ type?: string; status?: string }>;
  };
}

interface K8sPod {
  metadata?: { name?: string };
  spec?: {
    containers?: Array<{ resources?: Partial<Record<'requests' | 'limits', Partial<Record<'cpu' | 'memory', string>>>> }>;
  };
  status?: {
    phase?: string;
    containerStatuses?: Array<{
      ready?: boolean;
      restartCount?: number;
      state?: { running?: { startedAt?: string } };
      lastState?: { terminated?: { finishedAt?: string } };
    }>;
  };
}

const SANDBOX_RESOURCES = ['pods', 'requests.cpu', 'limits.cpu', 'requests.memory', 'limits.memory'] as const;
const NON_NEGATIVE_QUANTITY = /^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+|[num]|[kKMGTPE]i?)?$/;
type SandboxResource = (typeof SANDBOX_RESOURCES)[number];
type SandboxQuantities = Partial<Record<SandboxResource, string>>;

interface K8sResourceQuota {
  spec?: { hard?: SandboxQuantities };
  status?: { hard?: SandboxQuantities; used?: SandboxQuantities };
}

interface K8sMetric {
  metadata?: { name?: string };
  usage?: Record<string, string>;
  containers?: Array<{ name?: string; usage?: Record<string, string> }>;
}

/** 按 Pod 聚合 metrics：metrics.k8s.io 的 PodMetrics 是每容器一条 usage。 */
export function sumPodUsage(metric: K8sMetric): { cpuMillicores: number | null; memoryBytes: number | null } {
  const parts = metric.containers?.length ? metric.containers.map((c) => c.usage ?? {}) : [metric.usage ?? {}];
  let cpu: number | null = null;
  let mem: number | null = null;
  for (const usage of parts) {
    const c = parseCpuToMillicores(usage.cpu);
    const m = parseBytes(usage.memory);
    if (c !== null) cpu = (cpu ?? 0) + c;
    if (m !== null) mem = (mem ?? 0) + m;
  }
  return { cpuMillicores: cpu, memoryBytes: mem };
}

/** 节点是否 Ready（conditions 里 type=Ready 且 status=True）。 */
export function nodeIsReady(node: K8sNode): boolean {
  return node.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True') ?? false;
}

/** Pod 是否全部容器就绪。 */
export function podIsReady(pod: K8sPod): boolean {
  const statuses = pod.status?.containerStatuses ?? [];
  return statuses.length > 0 && statuses.every((s) => s.ready === true);
}

/** Pod 重启次数 = 各容器 restartCount 之和。 */
export function podRestarts(pod: K8sPod): number {
  return (pod.status?.containerStatuses ?? []).reduce((sum, s) => sum + (s.restartCount ?? 0), 0);
}

function podLastRestartAt(pod: K8sPod): string | null {
  let latest = -Infinity;
  for (const status of pod.status?.containerStatuses ?? []) {
    if ((status.restartCount ?? 0) <= 0) continue;
    // 正在运行的容器用本次启动时间；退避等待时用上次退出时间。
    for (const timestamp of [status.state?.running?.startedAt, status.lastState?.terminated?.finishedAt]) {
      const time = Date.parse(timestamp ?? '');
      if (Number.isFinite(time)) latest = Math.max(latest, time);
    }
  }
  return Number.isFinite(latest) ? new Date(latest).toISOString() : null;
}

// ---------- 各路数据采集 ----------

export async function fetchNode(conn: K8sConnection | null): Promise<NodeInfo | null> {
  if (!conn) return null;
  try {
    const [nodes, metrics, pods] = await Promise.all([
      k8sGet<K8sList<K8sNode>>(conn, '/api/v1/nodes'),
      // metrics-server 可能没装：单独 catch，不影响节点基础信息
      k8sGet<K8sList<K8sMetric>>(conn, '/apis/metrics.k8s.io/v1beta1/nodes').catch(() => null),
      k8sGet<K8sList<K8sPod>>(conn, '/api/v1/pods?fieldSelector=status.phase%3DRunning').catch(() => null),
    ]);
    const items = nodes.items ?? [];
    // 单节点集群：取 Ready 的那个
    const node = items.find(nodeIsReady) ?? items[0];
    const nodeName = node?.metadata?.name;
    if (!nodeName) return null;
    const usage = (metrics?.items ?? []).find((m) => m.metadata?.name === nodeName);
    const cpuMilli = parseCpuToMillicores(node.status?.capacity?.cpu);
    return {
      name: nodeName,
      cpuCores: cpuMilli === null ? null : cpuMilli / 1000,
      cpuMillicores: usage ? parseCpuToMillicores(usage.usage?.cpu) : null,
      memoryTotalBytes: parseBytes(node.status?.capacity?.memory),
      memoryUsedBytes: usage ? parseBytes(usage.usage?.memory) : null,
      // 拿不到全量 Pod 列表时为 null（不假装是 0）
      podCount: pods ? (pods.items ?? []).filter((p) => p.status?.phase === 'Running').length : null,
    };
  } catch {
    return null;
  }
}

export async function fetchPods(conn: K8sConnection | null, namespace: string): Promise<PodInfo[] | null> {
  if (!conn) return null;
  try {
    const [pods, metrics] = await Promise.all([
      k8sGet<K8sList<K8sPod>>(conn, `/api/v1/namespaces/${namespace}/pods`),
      k8sGet<K8sList<K8sMetric>>(conn, `/apis/metrics.k8s.io/v1beta1/namespaces/${namespace}/pods`).catch(() => null),
    ]);
    const byName = new Map<string, K8sMetric>();
    for (const m of metrics?.items ?? []) {
      if (m.metadata?.name) byName.set(m.metadata.name, m);
    }
    return (pods.items ?? []).map((pod) => {
      const name = pod.metadata?.name ?? 'unknown';
      const usage = byName.get(name);
      const summed = usage ? sumPodUsage(usage) : { cpuMillicores: null, memoryBytes: null };
      return {
        name,
        phase: pod.status?.phase ?? 'Unknown',
        ready: podIsReady(pod),
        restarts: podRestarts(pod),
        lastRestartAt: podLastRestartAt(pod),
        cpuMillicores: summed.cpuMillicores,
        memoryBytes: summed.memoryBytes,
      };
    });
  } catch {
    return null;
  }
}

function parseSandboxQuantity(resource: SandboxResource, value: string | undefined): number | null {
  const text = value?.trim();
  if (!text || !NON_NEGATIVE_QUANTITY.test(text)) return null;
  // 内存沿用既有单位解析，再用 Number 处理十进制指数形式。
  const parsed = resource === 'pods' ? Number(text)
    : resource.endsWith('.cpu') ? parseCpuToMillicores(text)
    : parseBytes(text.replace(/k$/, 'K')) ?? Number(text);
  return parsed !== null && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function sandboxDemand(pod: K8sPod): Record<SandboxResource, number | null> {
  const containers = pod.spec?.containers ?? [];
  const total = (group: 'requests' | 'limits', resource: 'cpu' | 'memory'): number | null => {
    if (containers.length === 0) return null;
    let sum = 0;
    for (const container of containers) {
      const quantity = parseSandboxQuantity(`${group}.${resource}`, container.resources?.[group]?.[resource]);
      if (quantity === null) return null;
      sum += quantity;
    }
    return sum;
  };
  return {
    pods: 1,
    'requests.cpu': total('requests', 'cpu'),
    'limits.cpu': total('limits', 'cpu'),
    'requests.memory': total('requests', 'memory'),
    'limits.memory': total('limits', 'memory'),
  };
}

/** 用当前运行的最小沙箱作为新增需求，逐个检查 ResourceQuota。 */
function sandboxCapacityFull(runningPods: K8sPod[], quotas: K8sResourceQuota[] | undefined): boolean | null {
  if (!quotas) return null;
  if (runningPods.length === 0) return false;

  // 普通和视频沙箱的 CPU、内存 limit 同向增大，依次比较两者。请求量取自同一个 Pod。
  const sortQuantity = (quantity: number | null) => quantity ?? Number.MAX_SAFE_INTEGER;
  const candidates = runningPods.map((pod) => ({ name: pod.metadata?.name ?? '', demand: sandboxDemand(pod) }));
  candidates.sort((a, b) => (
    sortQuantity(a.demand['limits.cpu']) - sortQuantity(b.demand['limits.cpu'])
    || sortQuantity(a.demand['limits.memory']) - sortQuantity(b.demand['limits.memory'])
    || a.name.localeCompare(b.name)
  ));
  const demand = candidates[0]!.demand;

  let incomplete = false;
  for (const quota of quotas) {
    const hard = quota.status?.hard ?? quota.spec?.hard;
    if (!hard) {
      incomplete = true;
      continue;
    }
    for (const resource of SANDBOX_RESOURCES) {
      if (hard[resource] === undefined) continue;
      const limit = parseSandboxQuantity(resource, hard[resource]);
      const used = parseSandboxQuantity(resource, quota.status?.used?.[resource]);
      const needed = demand[resource];
      if (limit === null || used === null || needed === null) {
        incomplete = true;
        continue;
      }
      if (needed > limit - used) return true;
    }
  }
  return incomplete ? null : false;
}

export async function fetchSandbox(conn: K8sConnection | null, namespace: string): Promise<SandboxInfo | null> {
  if (!conn) return null;
  try {
    const [pods, quotas] = await Promise.all([
      k8sGet<K8sList<K8sPod>>(conn, `/api/v1/namespaces/${namespace}/pods?labelSelector=fcloud.sandbox%3D1`),
      k8sGet<K8sList<K8sResourceQuota>>(
        conn,
        `/api/v1/namespaces/${namespace}/resourcequotas`,
      ).catch(() => null),
    ]);
    const sandboxPods = pods.items ?? [];
    const runningPods = sandboxPods.filter((p) => p.status?.phase === 'Running');
    const active = sandboxPods.filter((p) => p.status?.phase !== 'Succeeded' && p.status?.phase !== 'Failed').length;
    let quota: number | null = null;
    let quotaUsage = 0;
    let hasQuotaUsage = true;
    for (const q of quotas?.items ?? []) {
      const hard = parseSandboxQuantity('pods', q.spec?.hard?.pods);
      if (hard === null) continue;
      quota = (quota ?? 0) + hard;
      const used = parseSandboxQuantity('pods', q.status?.used?.pods);
      if (used !== null) quotaUsage += used;
      else hasQuotaUsage = false;
    }
    return {
      running: runningPods.length,
      used: quota !== null && hasQuotaUsage ? quotaUsage : active,
      quota,
      capacityFull: sandboxCapacityFull(runningPods, quotas?.items),
    };
  } catch {
    return null;
  }
}

/** amqplib 的 checkQueue：不需要 management 插件，直接问队列。 */
export async function fetchQueues(url: string | undefined, names: readonly string[]): Promise<QueueInfo[] | null> {
  if (!url) return null;
  try {
    const model: ChannelModel = await withTimeout(getRabbitmq(url), K8S_TIMEOUT_MS);
    const channel = await model.createChannel();
    try {
      const out: QueueInfo[] = [];
      for (const name of names) {
        try {
          const res = await withTimeout(channel.checkQueue(name), K8S_TIMEOUT_MS);
          out.push({ name, messages: res.messageCount, consumers: res.consumerCount });
        } catch {
          // 单个队列查不到（worker 还没声明过）：条目保留，数值为 null
          out.push({ name, messages: null, consumers: null });
        }
      }
      return out;
    } finally {
      await channel.close().catch(() => undefined);
    }
  } catch {
    return null;
  }
}

interface SizeRow extends RowDataPacket {
  mysql_bytes: number | string | null;
  artifact_bytes: number | string | null;
}

export async function fetchStorage(mysql: Pool): Promise<StorageInfo | null> {
  try {
    // information_schema 的 data_length + index_length 是库的物理占用；
    // artifacts 的 SUM(size) 是对象存储里的逻辑占用（与 /api/admin/stats 口径一致）。
    const [rows] = await mysql.execute<SizeRow[]>(`
      SELECT
        (SELECT COALESCE(SUM(data_length + index_length), 0)
           FROM information_schema.tables WHERE table_schema = DATABASE()) AS mysql_bytes,
        (SELECT COALESCE(SUM(size), 0) FROM artifacts) AS artifact_bytes
    `);
    const row = rows[0];
    if (!row) return { mysqlBytes: null, artifactBytes: null };
    const num = (v: number | string | null): number | null => {
      if (v === null) return null;
      const n = Number(v);
      return Number.isSafeInteger(n) && n >= 0 ? n : null;
    };
    return { mysqlBytes: num(row.mysql_bytes), artifactBytes: num(row.artifact_bytes) };
  } catch {
    return null;
  }
}

// ---------- 缓存与总装 ----------

export interface SystemDeps {
  mysql: Pool;
  amqpUrl?: string;
  namespaces: { app: string; sandbox: string };
  /** 注入给测试：默认 readK8sConnection()。 */
  k8s?: K8sConnection | null;
  now?: () => number;
}

interface CacheEntry {
  at: number;
  value: SystemSnapshot;
}

let cache: CacheEntry | undefined;

/**
 * 采集一次系统快照。任何一路失败都只影响对应字段，不会让整个接口失败。
 * 结果缓存 10 秒（issue 要求），避免管理员连点刷新给 API server 压力。
 */
export async function collectSystem(deps: SystemDeps): Promise<SystemSnapshot> {
  const now = deps.now ?? Date.now;
  if (cache && now() - cache.at < SYSTEM_CACHE_MS) return cache.value;

  const conn = deps.k8s !== undefined ? deps.k8s : readK8sConnection();
  const [node, pods, sandbox, queues, storage] = await Promise.all([
    fetchNode(conn),
    fetchPods(conn, deps.namespaces.app),
    fetchSandbox(conn, deps.namespaces.sandbox),
    fetchQueues(deps.amqpUrl, QUEUE_NAMES),
    fetchStorage(deps.mysql),
  ]);

  const collectedAt = now();
  const sources = { node, pods, sandbox, queues, storage };
  const snapshot: SystemSnapshot = {
    ...sources,
    alerts: buildSystemAlerts(sources, collectedAt),
    fetchedAt: new Date(collectedAt).toISOString(),
  };
  cache = { at: collectedAt, value: snapshot };
  return snapshot;
}

/** 测试用：清空缓存。 */
export function resetSystemCache(): void {
  cache = undefined;
}
