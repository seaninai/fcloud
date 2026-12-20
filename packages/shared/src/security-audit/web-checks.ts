// 纯被动 Web 安全体检（调研报告模块 4.4 / 4.6 组合 B 的「自研 headers/CORS 脚本」那一半）。
//
// 设计红线（写在最前面，改这个文件前先读一遍）：
//   1. **非破坏性**：只发 GET，不带 payload、不猜密码、不爆路径、不发 OPTIONS/PUT/DELETE。整套检查最坏情况就是
//      5 个 GET（首页、`.env`、`/.git/HEAD`、`/robots.txt`）+ 一次 TLS 握手。
//      ——不做目录爆破、不做参数注入。
//   2. **串行 + 限速**：所有请求排队顺序发出，相邻请求开始时间间隔 ≥ `minRequestIntervalMs`（默认 300ms）。
//      并发在这里没有收益，只有把对方打挂的风险。
//   3. **只走 80/443**：URL 一律用 `https://<domain>/` 与 `http://<domain>/`（默认端口），
//      不接自定义端口，所以 `http://host:8080` 这种内网服务地址根本构造不出来。
//   4. **不跟随跨域重定向**：跳出去就是扫了别人没授权的域，直接停。
//   5. 不引 GPL/AGPL 工具：TLS 用 Node 内置 `node:tls`，头部/CORS 用内置 fetch，
//      相当于 MIT 的 gitleaks / trivy 那条路线里「自研 headers 脚本」的做法（报告 4.7 第 1 条）。
//
// 输出：`SecurityFinding[]`，每条都带可复核的 evidence（实际观察到的头/状态码），
// 便于「单规则集误报直接推给用户」这个问题（报告 4.7 第 6 条）——证据不足就降级或不出条目。
import { connect as tlsConnect } from 'node:tls';
import type { PeerCertificate } from 'node:tls';
import { URL } from 'node:url';
import { DomainVerifyError, assertPublicResolution, normalizeTargetDomain } from './domain-verify.js';
import type { FetchFn, ResolveIpFn } from './domain-verify.js';

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface SecurityFinding {
  /** 稳定 id，前端按它做去重 / 折叠 / 白名单（如 `headers/missing-hsts`）。 */
  id: string;
  severity: Severity;
  title: string;
  /** 实际观察到的内容（响应头 / 状态码 / 证书字段），**不含**任何响应正文，也不含凭据。 */
  evidence: string;
  remediation: string;
}

/** 检查项的固定顺序，审计表的 checks_json 按这个顺序写。 */
export const CHECKS = [
  'headers',
  'cookies',
  'cors',
  'exposure',
  'tls',
] as const;
export type CheckId = (typeof CHECKS)[number];

/** 默认请求间隔：300ms（报告 4.5 的 5 rps/域名更宽松，这里取更保守的值）。 */
export const DEFAULT_MIN_REQUEST_INTERVAL_MS = 300;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const DEFAULT_USER_AGENT = 'fcloud-passive-audit/1.0 (+https://fcloud.example/security-audit; passive GET only)';

/** CORS 探测用的来源。用一个明确不存在的域，任何回显都是误配证据。 */
export const CORS_PROBE_ORIGIN = 'https://evil.example';

/** TLS 证书剩余天数的分级阈值。 */
export const TLS_WARN_DAYS = 90;
export const TLS_CRITICAL_DAYS = 30;

export interface TlsProbeResult {
  /** 协商出的协议版本，如 `TLSv1.3`。 */
  protocol: string;
  /** 证书到期时间（UTC）。 */
  validTo: Date | null;
  /** 证书完整链校验的失败原因；`null` = 链看起来是有效的。 */
  authorizationError: string | null;
}

export type TlsProbeFn = (domain: string) => Promise<TlsProbeResult>;

export interface PassiveAuditOptions {
  fetchFn?: FetchFn;
  resolveIp?: ResolveIpFn;
  tlsProbe?: TlsProbeFn;
  /** 相邻请求最小间隔（毫秒），默认 300；测试可调小或注入假时钟。 */
  minRequestIntervalMs?: number;
  timeoutMs?: number;
  /** 时钟与睡眠可注入，单测不需要真的等 300ms×N。 */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  userAgent?: string;
  /** 证书剩余天数低于这些阈值时出条目，默认 90 / 30。 */
  tlsWarnDays?: number;
  tlsCriticalDays?: number;
}

export interface PassiveAuditResult {
  /** 标准化后的域名（调用方应当把它落进审计表）。 */
  domain: string;
  /** 实际体检用的协议：https 优先，https 连不上才回落 http。 */
  scheme: 'https' | 'http';
  /** 检查项是否全部跑完；某项内部抛错会记进 `errors` 但整体不失败。 */
  findings: SecurityFinding[];
  /** 实际发出的请求数（审计表要记 request_count）。 */
  requestCount: number;
  /** 每项检查的完成情况，便于前端显示「哪些项没跑成」。 */
  checksRun: CheckId[];
  /** 单项失败（网络错误等）。不影响其它项，也不当成发现。 */
  errors: { check: CheckId; message: string }[];
}

/** 域名本身不合法 / 解析到内网时抛出，调用方不该发任何请求。 */
export class PassiveAuditRefusedError extends Error {
  readonly code: 'invalid_domain' | 'private_address' | 'unresolvable';
  constructor(code: 'invalid_domain' | 'private_address' | 'unresolvable', message: string) {
    super(message);
    this.name = 'PassiveAuditRefusedError';
    this.code = code;
  }
}

interface HttpResponse {
  status: number;
  headers: Headers;
  url: string;
}

class TimeoutError extends Error {}

async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new TimeoutError(`Timed out after ${ms}ms`));
    }, ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work(controller.signal), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 串行限速器：所有请求排队，相邻两次**开始**间隔不小于 `minIntervalMs`。
 *
 * 用「上次开始时间」而不是「上次结束时间」计算，是为了让间隔的语义与报告一致（请求频率而非空闲时间）。
 */
class SerialRateLimiter {
  private tail: Promise<unknown> = Promise.resolve();
  private lastStart: number | null = null;
  private starts: number[] = [];

  constructor(
    private readonly minIntervalMs: number,
    private readonly now: () => number,
    private readonly sleep: (ms: number) => Promise<void>,
  ) {}

  get startTimestamps(): readonly number[] {
    return this.starts;
  }

  schedule<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(async () => {
      if (this.lastStart !== null) {
        const elapsed = this.now() - this.lastStart;
        const wait = this.minIntervalMs - elapsed;
        if (wait > 0) await this.sleep(wait);
      }
      this.lastStart = this.now();
      this.starts.push(this.lastStart);
      return task();
    });
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

/** 只允许默认端口的 http/https，且主机必须等于已授权域。 */
function buildUrl(domain: string, scheme: 'https' | 'http', path: string): string {
  return `${scheme}://${domain}${path}`;
}

/** 重定向目标是否仍在同一个域、同一 scheme（跳域即停）。 */
function sameOriginTarget(location: string, currentUrl: string, domain: string, scheme: 'https' | 'http'): string | null {
  let target: URL;
  try {
    target = new URL(location, currentUrl);
  } catch {
    return null;
  }
  if (target.protocol !== `${scheme}:`) return null;
  if (target.hostname.toLowerCase() !== domain) return null;
  // 显式端口一律拒绝（只走 80/443 默认端口）
  if (target.port !== '' && target.port !== (scheme === 'https' ? '443' : '80')) return null;
  return target.toString();
}

interface RequestOptions {
  headers?: Record<string, string>;
  /** 允许的响应体上限；`undefined` = 不读正文。 */
  readBodyLimit?: number;
}

/**
 * 发一个 GET：手动跟同源重定向、超时、限速。**不读正文**（除非显式要求，且读取量有上限）。
 * 体检只需要状态码与响应头，读正文既浪费也对被扫站点不礼貌。
 */
async function safeGet(
  domain: string,
  scheme: 'https' | 'http',
  path: string,
  limiter: SerialRateLimiter,
  fetchFn: FetchFn,
  timeoutMs: number,
  userAgent: string,
  options: RequestOptions = {},
): Promise<{ response: HttpResponse; body: string | null }> {
  const startedAt = buildUrl(domain, scheme, path);
  let currentUrl = startedAt;
  let redirects = 0;

  for (;;) {
    const response = await limiter.schedule(() =>
      withTimeout(
        (signal) =>
          fetchFn(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            signal,
            headers: {
              'user-agent': userAgent,
              accept: '*/*',
              ...options.headers,
            },
          }),
        timeoutMs,
      ),
    );

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location === null) throw new Error(`HTTP ${response.status} without Location header.`);
      const target = sameOriginTarget(location, currentUrl, domain, scheme);
      if (target === null) {
        throw new Error(`Refusing redirect to a different origin (${location.slice(0, 120)}).`);
      }
      redirects += 1;
      if (redirects > MAX_REDIRECTS) throw new Error(`More than ${MAX_REDIRECTS} redirects.`);
      currentUrl = target;
      continue;
    }

    let body: string | null = null;
    if (options.readBodyLimit !== undefined && response.status === 200) {
      const raw = await withTimeout(() => response.text(), timeoutMs);
      body = raw.slice(0, options.readBodyLimit);
    }
    return {
      response: { status: response.status, headers: response.headers, url: currentUrl },
      body,
    };
  }
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

/** 默认 TLS 探测：Node 内置 `tls`，不引任何第三方 TLS 扫描器。 */
const defaultTlsProbe: TlsProbeFn = (domain) =>
  new Promise<TlsProbeResult>((resolve, reject) => {
    // rejectUnauthorized:false 只为拿到证书本身；链校验失败仍然会写进 authorizationError。
    const socket = tlsConnect({
      host: domain,
      port: 443,
      servername: domain,
      rejectUnauthorized: false,
      timeout: DEFAULT_TIMEOUT_MS,
    });
    const cleanup = (): void => {
      socket.removeAllListeners();
      socket.destroy();
    };
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate() as PeerCertificate | Record<string, never>;
      const validTo = 'valid_to' in cert && typeof cert.valid_to === 'string' ? new Date(cert.valid_to) : null;
      const authorizationError = socket.authorizationError;
      resolve({
        protocol: socket.getProtocol() ?? 'unknown',
        validTo: validTo !== null && Number.isNaN(validTo.getTime()) ? null : validTo,
        authorizationError:
          authorizationError === undefined || authorizationError === null ? null : String(authorizationError),
      });
      cleanup();
    });
    socket.once('timeout', () => {
      cleanup();
      reject(new Error('TLS handshake timed out.'));
    });
    socket.once('error', (error: Error) => {
      cleanup();
      reject(error);
    });
  });

// ---------------------------------------------------------------- ① 安全响应头

interface HeaderRule {
  header: string;
  severity: Severity;
  title: string;
  remediation: string;
  /** 返回 null = 合格；返回字符串 = 不合格的理由（写进 evidence）。 */
  evaluate?: (value: string) => string | null;
}

const HEADER_RULES: readonly HeaderRule[] = [
  {
    header: 'strict-transport-security',
    severity: 'medium',
    title: '缺少 HSTS（Strict-Transport-Security）',
    remediation:
      '加 `Strict-Transport-Security: max-age=31536000; includeSubDomains`，先确认全站 HTTPS 可用再启用 includeSubDomains。',
    evaluate: (value) => {
      const match = /max-age\s*=\s*(\d+)/i.exec(value);
      if (match === null) return 'max-age 缺失';
      const maxAge = Number(match[1]);
      // 180 天是业内（OWASP / hstspreload.org）常见的下限
      return maxAge >= 15_552_000 ? null : `max-age=${maxAge} 小于 180 天（15552000）`;
    },
  },
  {
    header: 'content-security-policy',
    severity: 'medium',
    title: '缺少 CSP（Content-Security-Policy）',
    remediation:
      '先上 `default-src \'self\'; object-src \'none\'; base-uri \'none\'`，再逐步收紧；需要内联时用 nonce 而不是放开 unsafe-inline。',
    evaluate: (value) => {
      const weak: string[] = [];
      if (/'unsafe-inline'/i.test(value)) weak.push("'unsafe-inline'");
      if (/'unsafe-eval'/i.test(value)) weak.push("'unsafe-eval'");
      if (/\*\s*(;|$)/.test(value)) weak.push('通配符 *');
      return weak.length === 0 ? null : `策略含 ${weak.join(' / ')}，防护基本失效`;
    },
  },
  {
    header: 'x-frame-options',
    severity: 'low',
    title: '缺少 X-Frame-Options',
    remediation: "加 `X-Frame-Options: DENY`（或改由 CSP `frame-ancestors 'none'` 覆盖），防点击劫持。",
  },
  {
    header: 'x-content-type-options',
    severity: 'low',
    title: '缺少 X-Content-Type-Options',
    remediation: '加 `X-Content-Type-Options: nosniff`，阻止浏览器 MIME 嗅探把上传内容当脚本执行。',
  },
  {
    header: 'referrer-policy',
    severity: 'low',
    title: '缺少 Referrer-Policy',
    remediation: '加 `Referrer-Policy: strict-origin-when-cross-origin`（或 `no-referrer`），避免 URL 里的参数泄露给第三方。',
  },
  {
    header: 'permissions-policy',
    severity: 'low',
    title: '缺少 Permissions-Policy',
    remediation:
      '按需显式关闭不需要的能力，例如 `Permissions-Policy: geolocation=(), camera=(), microphone=(), payment=()`。',
  },
];

function checkHeaders(headers: Headers, baseUrl: string): SecurityFinding[] {
  const findings: SecurityFinding[] = [];
  for (const rule of HEADER_RULES) {
    const value = headers.get(rule.header);
    if (value === null) {
      findings.push({
        id: `headers/missing-${rule.header}`,
        severity: rule.severity,
        title: rule.title,
        evidence: `${baseUrl} 的响应头里没有 ${rule.header}。`,
        remediation: rule.remediation,
      });
      continue;
    }
    const problem = rule.evaluate?.(value) ?? null;
    if (problem !== null) {
      findings.push({
        id: `headers/weak-${rule.header}`,
        severity: rule.severity,
        title: `${rule.header} 配置偏弱`,
        evidence: `${rule.header}: ${value.slice(0, 300)} —— ${problem}`,
        remediation: rule.remediation,
      });
    }
  }

  // 版本号泄露：不是漏洞，但会把指纹送给攻击者
  const disclosed = ['server', 'x-powered-by', 'x-aspnet-version']
    .map((name) => [name, headers.get(name)] as const)
    .filter((entry): entry is readonly [string, string] => entry[1] !== null);
  if (disclosed.length > 0) {
    findings.push({
      id: 'headers/version-disclosure',
      severity: 'info',
      title: '响应头泄露服务端软件信息',
      evidence: disclosed.map(([name, value]) => `${name}: ${value.slice(0, 120)}`).join('；'),
      remediation: '在反向代理层去掉或写成固定值（如 `Server: nginx`、去掉 `X-Powered-By`）。',
    });
  }
  return findings;
}

// ---------------------------------------------------------------- ② Cookie 安全属性

/** 解析一条 Set-Cookie 的名字与属性（只取属性名，不取 cookie 值）。 */
export function parseSetCookie(raw: string): { name: string; attributes: Set<string> } {
  const parts = raw.split(';');
  const pair = parts[0] ?? '';
  const name = (pair.split('=')[0] ?? '').trim();
  const attributes = new Set<string>();
  for (const part of parts.slice(1)) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    attributes.add(trimmed.split('=')[0]?.trim().toLowerCase() ?? '');
  }
  return { name, attributes };
}

function checkCookies(headers: Headers, baseUrl: string, usingHttps: boolean): SecurityFinding[] {
  const setCookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  const findings: SecurityFinding[] = [];
  for (const raw of setCookies) {
    const { name, attributes } = parseSetCookie(raw);
    if (name === '') continue;
    const missing: string[] = [];
    if (!attributes.has('httponly')) missing.push('HttpOnly');
    // `__Host-` / `__Secure-` 前缀在规范上就要求 Secure，这里也按 https 检查
    if (usingHttps && !attributes.has('secure')) missing.push('Secure');
    if (!attributes.has('samesite')) missing.push('SameSite');
    if (missing.length === 0) continue;

    // 缺 Secure 的后果比缺 HttpOnly 重：明文信道直接回落，可被旁路读取
    const severity: Severity =
      missing.includes('Secure') && usingHttps ? 'medium' : missing.includes('HttpOnly') ? 'medium' : 'low';
    findings.push({
      id: `cookies/${name}-missing-${missing.join('-').toLowerCase()}`,
      severity,
      title: `Cookie「${name}」缺少 ${missing.join(' / ')}`,
      evidence: `${baseUrl} 的 Set-Cookie（${name}）缺少属性：${missing.join('、')}；已有属性：${
        [...attributes].join('、') || '（无）'
      }`,
      remediation:
        '登录态 Cookie 一律 `HttpOnly; Secure; SameSite=Lax`（跨站嵌入场景用 `SameSite=None; Secure`）；' +
        '最高权限的 Cookie 用 `__Host-` 前缀。',
    });
  }
  return findings;
}

// ---------------------------------------------------------------- ③ CORS 误配

function checkCors(headers: Headers, baseUrl: string): SecurityFinding[] {
  const allowOrigin = headers.get('access-control-allow-origin');
  const allowCredentials = headers.get('access-control-allow-credentials');
  if (allowOrigin === null) return [];

  const echoesProbe = allowOrigin.trim() === CORS_PROBE_ORIGIN;
  const credentials = allowCredentials !== null && allowCredentials.trim().toLowerCase() === 'true';

  if (echoesProbe && credentials) {
    return [
      {
        id: 'cors/reflect-origin-with-credentials',
        severity: 'high',
        title: 'CORS 回显任意 Origin 且允许携带凭据',
        evidence: `带 \`Origin: ${CORS_PROBE_ORIGIN}\` 请求 ${baseUrl}，响应 \`Access-Control-Allow-Origin: ${allowOrigin}\`、\`Access-Control-Allow-Credentials: ${allowCredentials}\`。任何站点都能读取带登录态的响应。`,
        remediation:
          '改成固定白名单比对（精确匹配 scheme+host，含端口），命中才回显该 Origin 并允许凭据；其余请求不要返回 CORS 头。',
      },
    ];
  }
  if (echoesProbe) {
    return [
      {
        id: 'cors/reflect-arbitrary-origin',
        severity: 'medium',
        title: 'CORS 回显任意 Origin（未带凭据）',
        evidence: `带 \`Origin: ${CORS_PROBE_ORIGIN}\` 请求 ${baseUrl}，响应 \`Access-Control-Allow-Origin: ${allowOrigin}\`（ACA-Credentials=${
          allowCredentials ?? '缺省'
        }）。公开数据可被任意站点读取。`,
        remediation: '把允许的来源写成显式白名单；需要公开的只读接口请用不带凭据的服务端调用。',
      },
    ];
  }
  if (allowOrigin.trim() === '*') {
    return [
      {
        id: 'cors/wildcard-origin',
        severity: 'low',
        title: 'CORS 允许任意来源（`*`）',
        evidence: `${baseUrl} 返回 \`Access-Control-Allow-Origin: *\`（ACA-Credentials=${
          allowCredentials ?? '缺省'
        }）。浏览器规范下 \`*\` 与凭据不可同时生效，风险限于公开数据。`,
        remediation: '若接口会逐步包含用户数据，请换成精确白名单；纯公开静态资源可以保留。',
      },
    ];
  }
  return [];
}

// ---------------------------------------------------------------- ④ 敏感文件暴露

interface ExposureRule {
  path: string;
  /** 稳定的发现 id（前端去重 / 白名单按它），不随路径写法变。 */
  id: string;
  /** 命中时的严重度；`null` = 不是漏洞（如 robots.txt 只是信息）。 */
  severity: Severity | null;
  title: string;
  remediation: string;
  /** 状态码 200 时，是不是「真的暴露」还是「软 404 / 单页应用兜底」。 */
  looksExposed: (headers: Headers) => boolean;
  evidenceOf: (headers: Headers) => string;
}

/** 只查这三个固定路径，不做爆破（报告 4.4 的 info 级暴露面模板同量级）。 */
const EXPOSURE_RULES: readonly ExposureRule[] = [
  {
    path: '/.env',
    id: 'exposure/dotenv',
    severity: 'critical',
    title: '`.env` 文件可公开访问',
    remediation:
      '立刻从 web 根目录移除该文件，轮换其中所有密钥（访问日志里可能已经有扫描记录），并加一条前置 404 规则。',
    // 软 404（SPA 兜底）会返回 index.html：Content-Type 是 text/html。真实 .env 是 text/plain 且有内容长度。
    looksExposed: (headers) => {
      const contentType = headers.get('content-type') ?? '';
      const raw = headers.get('content-length');
      const length = raw === null ? Number.NaN : Number(raw);
      // Content-Length 缺失时按「有内容」处理：脆弱的服务器确实会省略它
      return !contentType.includes('html') && (Number.isFinite(length) ? length > 0 : true);
    },
    evidenceOf: (headers) =>
      `状态码 200，Content-Type=${headers.get('content-type') ?? '缺省'}，Content-Length=${
        headers.get('content-length') ?? '缺省'
      }（未读取正文，避免把其中的凭据带出站点）`,
  },
  {
    path: '/.git/HEAD',
    id: 'exposure/git-head',
    severity: 'high',
    title: '`.git` 目录可公开访问',
    remediation:
      '在 web 根目录外存放仓库，或加一条拒绝 `/.git/` 的规则；随后按泄露处理（历史里的密钥要轮换）。',
    looksExposed: (headers) => {
      const contentType = headers.get('content-type') ?? '';
      const raw = headers.get('content-length');
      const length = raw === null ? Number.NaN : Number(raw);
      // 真实的 HEAD 文件只有一行 `ref: refs/heads/xxx`，几十字节
      return !contentType.includes('html') && (!Number.isFinite(length) || length < 200);
    },
    evidenceOf: (headers) =>
      `状态码 200，Content-Type=${headers.get('content-type') ?? '缺省'}，Content-Length=${
        headers.get('content-length') ?? '缺省'
      }`,
  },
  {
    path: '/robots.txt',
    id: 'exposure/robots',
    // robots.txt 本身不是漏洞，也不构成访问授权（RFC 9309 §1）。
    // 只有它把内部路径写出来时才算信息泄露——那条由正文解析单独产出，所以这里不出条目。
    severity: null,
    title: 'robots.txt 可访问',
    remediation: 'robots.txt 不是访问控制，不能公开的路径要有真正的鉴权。',
    looksExposed: () => false,
    evidenceOf: (headers) => `状态码 200，Content-Type=${headers.get('content-type') ?? '缺省'}`,
  },
];

function checkExposureFingerprint(rule: ExposureRule, status: number, headers: Headers): SecurityFinding | null {
  if (rule.severity === null) return null;
  if (status !== 200) return null;
  if (!rule.looksExposed(headers)) return null; // 软 404 / 兜底页面，不算暴露
  return {
    id: rule.id,
    severity: rule.severity,
    title: rule.title,
    evidence: `GET https://<domain>${rule.path} → ${rule.evidenceOf(headers)}`,
    remediation: rule.remediation,
  };
}

/** 从 robots.txt 正文里抽 Disallow / Allow 路径。只做行解析，不执行任何规则。 */
export function extractRobotsPaths(body: string, limit = 20): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const line of body.split(/\r?\n/)) {
    const match = /^\s*(?:Disallow|Allow)\s*:\s*(\S+)/i.exec(line);
    if (match === null) continue;
    const path = match[1] ?? '';
    // `Disallow: /` 与空值没有信息量
    if (path === '/' || path === '') continue;
    if (seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
    if (paths.length >= limit) break;
  }
  return paths;
}

// ---------------------------------------------------------------- ⑤ TLS

function checkTls(probe: TlsProbeResult, domain: string, now: Date, warnDays: number, criticalDays: number): SecurityFinding[] {
  const findings: SecurityFinding[] = [];

  const modernProtocol = /^TLSv1\.[23]$/i.test(probe.protocol);
  if (!modernProtocol) {
    findings.push({
      id: `tls/legacy-protocol-${probe.protocol.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
      severity: 'high',
      title: `TLS 协商出过时协议（${probe.protocol}）`,
      evidence: `对 ${domain}:443 的握手使用的协议版本是 ${probe.protocol}（期望 TLSv1.2 或 TLSv1.3）。`,
      remediation:
        '在服务器侧只启用 TLSv1.2 / TLSv1.3（`ssl_protocols TLSv1.2 TLSv1.3;`），并关闭弱套件（RC4/3DES/EXPORT）。',
    });
  }

  if (probe.validTo === null) {
    findings.push({
      id: 'tls/cert-unreadable',
      severity: 'medium',
      title: '读不到 TLS 证书有效期',
      evidence: `对 ${domain}:443 的握手成功，但证书对象里没有 valid_to。`,
      remediation: '确认证书链完整（部署时带上中间证书）；用 `openssl s_client -showcerts` 复核。',
    });
  } else {
    const days = Math.floor((probe.validTo.getTime() - now.getTime()) / 86_400_000);
    if (days < 0) {
      findings.push({
        id: 'tls/cert-expired',
        severity: 'high',
        title: 'TLS 证书已过期',
        evidence: `证书有效期至 ${probe.validTo.toISOString()}，已过期 ${-days} 天。`,
        remediation: '立即续期并确认自动续期链路（ACME / 证书管理平台）有告警。',
      });
    } else if (days < criticalDays) {
      findings.push({
        id: 'tls/cert-expiring-soon',
        severity: 'medium',
        title: `TLS 证书将在 ${days} 天内到期`,
        evidence: `证书有效期至 ${probe.validTo.toISOString()}，剩余 ${days} 天（阈值 ${criticalDays} 天）。`,
        remediation: '确认自动续期任务在跑；续期前手工触发一次并验证新证书已生效。',
      });
    } else if (days < warnDays) {
      findings.push({
        id: 'tls/cert-expiring',
        severity: 'low',
        title: `TLS 证书剩余 ${days} 天`,
        evidence: `证书有效期至 ${probe.validTo.toISOString()}，剩余 ${days} 天（阈值 ${warnDays} 天）。`,
        remediation: '确认续期链路正常，无需立即处理。',
      });
    }
  }

  if (probe.authorizationError !== null) {
    findings.push({
      id: 'tls/cert-chain-invalid',
      severity: 'high',
      title: 'TLS 证书链校验未通过',
      evidence: `对 ${domain}:443 的证书校验失败：${probe.authorizationError}。`,
      remediation: '补全中间证书、确认证书与域名匹配；自签证书只允许出现在内网测试环境。',
    });
  }
  return findings;
}

// ---------------------------------------------------------------- 主入口

/**
 * 跑一轮纯被动的 Web 安全体检。
 *
 * 前置条件：调用方必须已经通过 `verifyDomainOwnership` 建了**有效且未过期**的授权记录；
 * 本函数只负责「技术上不越界」，不负责「有没有授权」（授权每轮重查是调用方的责任，报告 4.5）。
 */
export async function runPassiveWebAudit(domain: unknown, opts: PassiveAuditOptions = {}): Promise<PassiveAuditResult> {
  let normalized: string;
  try {
    normalized = normalizeTargetDomain(domain);
  } catch (error) {
    const message = error instanceof DomainVerifyError ? error.message : 'Domain is invalid.';
    throw new PassiveAuditRefusedError('invalid_domain', message);
  }

  const resolveIp = opts.resolveIp;
  try {
    await assertPublicResolution(normalized, resolveIp);
  } catch (error) {
    if (error instanceof DomainVerifyError) {
      const code = error.code === 'private_address' ? 'private_address' : 'unresolvable';
      throw new PassiveAuditRefusedError(code, error.message);
    }
    throw new PassiveAuditRefusedError('unresolvable', `Domain "${normalized}" does not resolve.`);
  }

  const fetchFn: FetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init));
  const tlsProbe: TlsProbeFn = opts.tlsProbe ?? defaultTlsProbe;
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? defaultSleep;
  const minInterval = opts.minRequestIntervalMs ?? DEFAULT_MIN_REQUEST_INTERVAL_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
  const limiter = new SerialRateLimiter(minInterval, now, sleep);

  let requestCount = 0;
  const errors: { check: CheckId; message: string }[] = [];
  const findings: SecurityFinding[] = [];
  const checksRun: CheckId[] = [];

  // 首页：https 优先；握手/网络失败才回落 http（回落本身就是「不支持 HTTPS」的证据来源）
  let scheme: 'https' | 'http' = 'https';
  let baseUrl = `https://${normalized}/`;
  let baseHeaders: Headers | null = null;
  try {
    requestCount += 1;
    const { response } = await safeGet(normalized, 'https', '/', limiter, fetchFn, timeoutMs, userAgent, {
      headers: { origin: CORS_PROBE_ORIGIN },
    });
    baseHeaders = response.headers;
    baseUrl = `https://${normalized}/`;
  } catch (httpsError) {
    errors.push({ check: 'headers', message: `HTTPS 首页请求失败：${(httpsError as Error).message}` });
    try {
      requestCount += 1;
      const { response } = await safeGet(normalized, 'http', '/', limiter, fetchFn, timeoutMs, userAgent, {
        headers: { origin: CORS_PROBE_ORIGIN },
      });
      scheme = 'http';
      baseUrl = `http://${normalized}/`;
      baseHeaders = response.headers;
      findings.push({
        id: 'transport/no-https',
        severity: 'high',
        title: '站点不支持 HTTPS（仅 HTTP 可用）',
        evidence: `对 https://${normalized}/ 的请求失败，回落到 http://${normalized}/ 才拿到响应。`,
        remediation: '启用 HTTPS 并配置自动续期；随后加 HSTS 与全站 301 到 https。',
      });
    } catch (httpError) {
      errors.push({ check: 'headers', message: `HTTP 首页请求也失败：${(httpError as Error).message}` });
    }
  }

  if (baseHeaders !== null) {
    findings.push(...checkHeaders(baseHeaders, baseUrl));
    findings.push(...checkCookies(baseHeaders, baseUrl, scheme === 'https'));
    findings.push(...checkCors(baseHeaders, baseUrl));
    checksRun.push('headers', 'cookies', 'cors');
  }

  // ④ 敏感文件：固定三个路径，串行，状态码 + 特征头判断
  for (const rule of EXPOSURE_RULES) {
    try {
      requestCount += 1;
      const { response, body } = await safeGet(normalized, scheme, rule.path, limiter, fetchFn, timeoutMs, userAgent, {
        readBodyLimit: rule.path === '/robots.txt' ? 16_384 : undefined,
      });
      const finding = checkExposureFingerprint(rule, response.status, response.headers);
      if (finding !== null) findings.push(finding);

      // robots.txt 额外抽一下 Disallow 路径，作为 info 级信息泄露证据
      if (rule.path === '/robots.txt' && body !== null) {
        const paths = extractRobotsPaths(body);
        if (paths.length > 0) {
          findings.push({
            id: 'exposure/robots-disclosed-paths',
            severity: 'info',
            title: `robots.txt 暴露了 ${paths.length} 条内部路径`,
            evidence: `robots.txt 里的路径：${paths.slice(0, 10).join('、')}${paths.length > 10 ? ' …' : ''}。` +
              '注意：robots.txt 按 RFC 9309 §1 不构成访问授权，只作礼貌参考。',
            remediation: '这些路径要有真正的鉴权；能被 robots.txt 保护等于没有保护。',
          });
        }
      }
    } catch (error) {
      errors.push({ check: 'exposure', message: `${rule.path} 请求失败：${(error as Error).message}` });
    }
  }
  checksRun.push('exposure');

  // ⑤ TLS：只连 443
  try {
    requestCount += 1;
    const probe = await limiter.schedule(() => tlsProbe(normalized));
    findings.push(
      ...checkTls(
        probe,
        normalized,
        new Date(now()),
        opts.tlsWarnDays ?? TLS_WARN_DAYS,
        opts.tlsCriticalDays ?? TLS_CRITICAL_DAYS,
      ),
    );
    checksRun.push('tls');
  } catch (error) {
    errors.push({ check: 'tls', message: `TLS 握手失败：${(error as Error).message}` });
  }

  // 去掉同一 host 上的重复发现（一次响应里同名 cookie 可能有多条）
  const deduped: SecurityFinding[] = [];
  const seen = new Set<string>();
  for (const finding of findings) {
    if (seen.has(finding.id)) continue;
    seen.add(finding.id);
    deduped.push(finding);
  }

  deduped.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  return { domain: normalized, scheme, findings: deduped, requestCount, checksRun, errors };
}

/** 严重度排序权重（升序 = 越严重越前）。 */
export const SEVERITY_ORDER: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

/** 审计表用的摘要：只留 id / severity / title，完整 evidence 走对象存储。 */
export function summarizeFindings(findings: readonly SecurityFinding[]): { id: string; severity: Severity; title: string }[] {
  return findings.map(({ id, severity, title }) => ({ id, severity, title }));
}

/** 一轮体检的最终状态（与 016 迁移的 status 取值一致）。 */
export function auditStatusOf(findings: readonly SecurityFinding[], errorCount: number): 'passed' | 'findings' | 'failed' {
  if (errorCount > 0 && findings.length === 0) return 'failed';
  return findings.length > 0 ? 'findings' : 'passed';
}
