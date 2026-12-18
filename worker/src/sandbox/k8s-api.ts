// 极简 k8s API 客户端：只实现沙箱驱动用到的几个调用，零依赖（Node 22 自带 fetch / WebSocket）。
//
// 认证：ServiceAccount token（Bearer）。
// TLS：集群 CA 通过 NODE_EXTRA_CA_CERTS 注入（Deployment 里指向 SA 挂载的 ca.crt），
//      fetch 和 WebSocket 都会信任它。
// exec：v4.channel.k8s.io 协议。WebSocket 不能自定义 header，token 走 k8s 支持的
//       子协议 base64url.bearer.authorization.k8s.io.<token>。
import { existsSync, readFileSync } from 'node:fs';

export interface K8sConnection {
  /** 例：https://10.43.0.1:443 */
  server: string;
  token: string;
}

const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';

/** 集群内：读 SA 挂载；本地调试：SANDBOX_K8S_SERVER + SANDBOX_K8S_TOKEN_FILE */
export function connectionFromEnv(env: NodeJS.ProcessEnv = process.env): K8sConnection {
  if (env.SANDBOX_K8S_SERVER) {
    const tokenFile = env.SANDBOX_K8S_TOKEN_FILE;
    if (!tokenFile) throw new Error('SANDBOX_K8S_SERVER 需要配合 SANDBOX_K8S_TOKEN_FILE');
    return { server: env.SANDBOX_K8S_SERVER.replace(/\/$/, ''), token: readFileSync(tokenFile, 'utf8').trim() };
  }
  const host = env.KUBERNETES_SERVICE_HOST;
  const port = env.KUBERNETES_SERVICE_PORT ?? '443';
  if (!host) throw new Error('不在集群内，且没有设置 SANDBOX_K8S_SERVER');
  const h = host.includes(':') ? `[${host}]` : host;
  const caFile = `${SA_DIR}/ca.crt`;
  // Node 对不存在的 NODE_EXTRA_CA_CERTS 只默默忽略，不加这行警告，
  // 问题会拖到第一次建沙箱时才以 TLS 错误出现（Deployment 里指向这个路径）。
  if (!existsSync(caFile)) {
    console.warn(`[worker] 警告：${caFile} 不存在，k8s API 的 TLS 校验会失败；检查 ServiceAccount token 是否挂载`);
  }
  return { server: `https://${h}:${port}`, token: readFileSync(`${SA_DIR}/token`, 'utf8').trim() };
}

export class K8sApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'K8sApiError';
  }
}

/** Pod 的可读子集（只声明启动判定要用的字段，见 k8s-wait.ts）。 */
export interface PodLike {
  metadata?: {
    name?: string;
    /** 创建时由 kubelet 分配；destroy 的 uid precondition 靠它（2026-12 事故）。 */
    uid?: string;
    /** 非空 = 正在删除（k8s 的 graceful deletion）。 */
    deletionTimestamp?: string;
  };
  status?: {
    phase?: string;
    containerStatuses?: Array<{
      ready?: boolean;
      /** 容器当前状态：waiting（启动中）/ running / terminated（已退出，reason 可能是 OOMKilled）。 */
      state?: {
        waiting?: { reason?: string; message?: string };
        running?: { startedAt?: string };
        terminated?: { reason?: string; message?: string; exitCode?: number };
      };
      /** 上一次的状态（重启过才有）：issue #141 用它的 terminated.reason 判断 OOM。 */
      lastState?: {
        waiting?: { reason?: string; message?: string };
        running?: { startedAt?: string };
        terminated?: { reason?: string; message?: string; exitCode?: number };
      };
    }>;
    conditions?: Array<{ type: string; status: string; message?: string }>;
  };
}

/** 事件的可读子集：判断「是不是正在拉镜像」只看 reason / message。 */
export interface K8sEvent {
  type?: string;
  reason?: string;
  message?: string;
  lastTimestamp?: string;
}

export interface ExecOutcome {
  stdout: Buffer;
  stderr: Buffer;
  /** k8s 返回的 V1Status（channel 3） */
  status: { status?: string; reason?: string; message?: string; details?: { causes?: { reason?: string; message?: string }[] } } | null;
}

const CH_STDIN = 0;
const CH_STDOUT = 1;
const CH_STDERR = 2;
const CH_ERROR = 3;
const STDIN_CHUNK = 64 * 1024;

/**
 * k8s 资源名只允许 DNS-1123 label 字符（小写字母、数字、`-`，首尾是字母数字）。
 * 名字会被拼进 API 的 URL 路径，不校验就能塞进 `../`、`?`、`#` 改写请求目标。
 * 我们自己生成的名字都满足这个格式（见 sandboxPodName），SERVICE_ACCOUNT 命名空间也一样，
 * 所以校验不会误伤；不满足直接抛错，不静默转义。
 */
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

export function assertK8sName(kind: 'namespace' | 'pod', value: string): string {
  if (!DNS_LABEL.test(value)) {
    throw new Error(`非法的 k8s ${kind} 名：${JSON.stringify(value)}（只允许小写字母、数字、-）`);
  }
  return value;
}

export class K8sApi {
  constructor(private readonly conn: K8sConnection) {}

  /**
   * 拼 Pod 相关的 REST 路径，并把名字校验掉。
   *
   * 所有建 / 查 / 删 / exec 的路径都从这里出，避免「只在 exec 和构造函数里校验、
   * REST 路径忘了校验」的漏网（审查意见）。名字进 URL 前必须是合法 DNS-1123 label。
   *
   * @param pod 省略时返回 Pod 集合路径（`.../pods`），用于 list / create。
   */
  podPath(namespace: string, pod?: string, query?: string): string {
    const ns = assertK8sName('namespace', namespace);
    const base = `/api/v1/namespaces/${ns}/pods`;
    const p = pod === undefined ? base : `${base}/${assertK8sName('pod', pod)}`;
    return query ? `${p}?${query}` : p;
  }

  /**
   * 列出 Pod 事件（issue #66，等就绪时判断是不是正在拉镜像）。
   *
   * 只查单个 Pod 的事件：用 fieldSelector `involvedObject.name=<pod>` 过滤，
   * RBAC 只需命名空间内 `events` 的 get/list（见 k8s/03-worker-rbac.yaml）。
   */
  async podEvents(namespace: string, pod: string): Promise<K8sEvent[]> {
    const ns = assertK8sName('namespace', namespace);
    const podName = assertK8sName('pod', pod);
    const qs = new URLSearchParams({ fieldSelector: `involvedObject.name=${podName}` });
    const res = await this.request<{ items?: K8sEvent[] }>(
      'GET',
      `/api/v1/namespaces/${ns}/events?${qs}`,
      undefined,
      // 事件只是辅助判断：查不到不该把等待卡死，15 秒超时足够
      15_000,
    );
    return res?.items ?? [];
  }

  async request<T = any>(method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
    const res = await fetch(`${this.conn.server}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.conn.token}`,
        accept: 'application/json',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 500);
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? message;
      } catch {
        /* 不是 JSON 就用原文 */
      }
      throw new K8sApiError(res.status, message);
    }
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /**
   * 在容器里执行命令。stdin 一次性发完（不依赖关闭 stdin：调用方用 `head -c N` 这类定长读取）。
   * 超时由调用方在命令里用 `timeout` 控制；这里的 timeoutMs 只是兜底，到点直接断开。
   */
  exec(
    namespace: string,
    pod: string,
    container: string,
    command: string[],
    opts: { stdin?: Uint8Array; timeoutMs: number },
  ): Promise<ExecOutcome> {
    const qs = new URLSearchParams();
    for (const c of command) qs.append('command', c);
    qs.set('container', container);
    qs.set('stdout', 'true');
    qs.set('stderr', 'true');
    if (opts.stdin) qs.set('stdin', 'true');
    // 名字拼 URL 前先校验：不允许 `../`、`?`、`#` 之类改写请求路径（见 assertK8sName）。
    // command 本身**不校验**——exec 的语义就是执行任意命令，隔离由沙箱 Pod 承担（CONTRACTS §9）。
    const ns = assertK8sName('namespace', namespace);
    const podName = assertK8sName('pod', pod);
    const url = `${this.conn.server.replace(/^http/, 'ws')}/api/v1/namespaces/${ns}/pods/${podName}/exec?${qs}`;
    const tokenProto = `base64url.bearer.authorization.k8s.io.${Buffer.from(this.conn.token).toString('base64url')}`;

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, ['v4.channel.k8s.io', tokenProto]);
      ws.binaryType = 'arraybuffer';
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let statusText = '';
      let settled = false;

      const finish = (e?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
          /* 已关闭 */
        }
        if (e) return reject(e);
        let status: ExecOutcome['status'] = null;
        if (statusText) {
          try {
            status = JSON.parse(statusText);
          } catch {
            status = { status: 'Failure', message: statusText };
          }
        }
        resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err), status });
      };

      const timer = setTimeout(() => finish(new Error(`exec 超时（${opts.timeoutMs}ms），连接已断开`)), opts.timeoutMs);

      ws.addEventListener('open', () => {
        if (!opts.stdin) return;
        const data = Buffer.from(opts.stdin);
        for (let i = 0; i < data.length; i += STDIN_CHUNK) {
          const part = data.subarray(i, i + STDIN_CHUNK);
          const frame = Buffer.allocUnsafe(part.length + 1);
          frame[0] = CH_STDIN;
          part.copy(frame, 1);
          ws.send(frame);
        }
      });
      ws.addEventListener('message', (ev) => {
        const buf = Buffer.from(ev.data as ArrayBuffer);
        if (buf.length === 0) return;
        const payload = buf.subarray(1);
        switch (buf[0]) {
          case CH_STDOUT:
            out.push(payload);
            break;
          case CH_STDERR:
            err.push(payload);
            break;
          case CH_ERROR:
            statusText += payload.toString('utf8');
            break;
        }
      });
      ws.addEventListener('close', () => finish());
      ws.addEventListener('error', (ev) => {
        const msg = (ev as unknown as { message?: string; error?: Error }).error?.message ?? 'WebSocket 错误';
        finish(new Error(`exec 连接失败：${msg}`));
      });
    });
  }
}
