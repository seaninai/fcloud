// 域名所有权校验（调研报告模块 4.5 / 4.7）——「授权网站安全体检」的合法性闸门。
//
// 三条硬规则（缺一条就等于无授权扫描）：
//   1. 目标必须是**公网域名**。裸 IP、IPv6、localhost、*.local / *.internal 等一律硬拒绝，
//      静态拒绝还不够，解析出来的地址也必须全部是公网（防 DNS 指到 127.0.0.1 / 169.254.169.254 这类 SSRF）。
//   2. 所有权证明沿用 ACME DNS-01 / HTTP-01 的语义：用户把 token 放到 `_fcloud-verify.<domain>` 的 TXT
//      记录，或 `https://<domain>/.well-known/fcloud-verify.txt`，**平台自己**从出站侧解析/抓取比对。
//   3. 校验过程只走 443（well-known）与 DNS；重定向**不得跨域**，否则一个授权过的域就能把你引到任意目标。
//
// 依赖全部可注入（resolveTxt / resolveIp / fetchFn / now / timeout），单测不碰真实网络。
import { domainToASCII } from 'node:url';
import { isIP } from 'node:net';
import { promises as dnsPromises } from 'node:dns';
import { randomBytes } from 'node:crypto';

export type DomainVerifyMethod = 'dns_txt' | 'well_known';

/** 校验失败的分类。调用方据此决定是「输入问题」还是「用户还没配好」。 */
export type DomainRejectReason =
  | 'empty'
  | 'not_a_bare_hostname'
  | 'invalid_idn'
  | 'too_long'
  | 'label_too_long'
  | 'invalid_chars'
  | 'label_hyphen'
  | 'ip_literal'
  | 'ipv6_literal'
  | 'single_label'
  | 'no_tld'
  | 'numeric_tld'
  | 'wildcard'
  | 'localhost'
  | 'reserved_suffix'
  | 'private_address'
  | 'unresolvable';

export class DomainVerifyError extends Error {
  readonly code: DomainRejectReason;
  constructor(code: DomainRejectReason, message: string) {
    super(message);
    this.name = 'DomainVerifyError';
    this.code = code;
  }
}

/** 域名最长 253 字符、单标签最长 63（RFC 1035 §2.3.4）。 */
export const MAX_DOMAIN_LENGTH = 253;
export const MAX_LABEL_LENGTH = 63;

/** DNS TXT 记录名前缀：`_fcloud-verify.<domain>`（与 ACME `_acme-challenge` 同构）。 */
export const VERIFY_TXT_PREFIX = '_fcloud-verify';
/** well-known 文件路径（与 ACME HTTP-01 / IndexNow key 文件同构）。 */
export const WELL_KNOWN_PATH = '/.well-known/fcloud-verify.txt';

/** 令牌格式：`fcloud-verify=` + 32 位小写 hex。 */
export const TOKEN_PREFIX = 'fcloud-verify=';
export const TOKEN_PATTERN = /^fcloud-verify=[0-9a-f]{32}$/;

/**
 * 保留 / 内部专用的 TLD 与后缀。这些不是「公网上能被第三方拥有的域」，
 * 允许它们会把体检变成内网探测入口。
 */
const RESERVED_SUFFIXES = new Set([
  'local',
  'internal',
  'intranet',
  'lan',
  'home',
  'homenet',
  'corp',
  'invalid',
  'test',
  'onion',
  'arpa',
  'localdomain',
  'localhost',
]);

/** `foo` / `foo.localhost` 之类的裸主机名（不是 FQDN）。 */
const RESERVED_HOSTNAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback']);

const LABEL_PATTERN = /^[a-z0-9-]+$/;

/**
 * 把用户输入标准化成一个可安全使用的公网域名；不合法就**抛** DomainVerifyError。
 *
 * 只接受「裸主机名」：带 scheme、路径、端口、query、`@`、空白、通配符的输入一律拒绝。
 * 不合法时宁可拒绝也不做「智能修补」——`https://evil.example@10.0.0.1/` 这类输入一旦被宽松解析就是 SSRF。
 */
export function normalizeTargetDomain(input: unknown): string {
  if (typeof input !== 'string') {
    throw new DomainVerifyError('empty', 'Domain must be a string.');
  }
  const raw = input.trim();
  if (raw === '') throw new DomainVerifyError('empty', 'Domain is empty.');
  // scheme / 路径 / 端口 / userinfo / 空白 / 通配符：都不是裸主机名
  if (raw.includes('*')) throw new DomainVerifyError('wildcard', 'Wildcard domains are not allowed.');
  if (/[\s/\\?#@:]/.test(raw) || raw.includes('://')) {
    throw new DomainVerifyError('not_a_bare_hostname', 'Provide a bare hostname without scheme, path, port or userinfo.');
  }
  // 去掉根标签的尾点（`example.com.` 是合法 FQDN 写法）
  const withoutRoot = raw.endsWith('.') ? raw.slice(0, -1) : raw;
  if (withoutRoot === '') throw new DomainVerifyError('empty', 'Domain is empty.');

  // 先看纯 ASCII 输入的 TLD：`example.123` 这类全数字 TLD 会被 domainToASCII 当成非法 IDN 返回空串，
  // 那样报出来的原因是「IDN 非法」，对排障没用。
  const lowered = withoutRoot.toLowerCase();
  if (/^[\x00-\x7f]+$/.test(lowered)) {
    const lastLabel = lowered.split('.').pop() ?? '';
    if (/^[0-9]+$/.test(lastLabel)) {
      throw new DomainVerifyError('numeric_tld', 'Top-level domain cannot be numeric.');
    }
  }

  const ascii = domainToASCII(lowered);
  if (ascii === '') throw new DomainVerifyError('invalid_idn', 'Domain cannot be converted to ASCII (invalid IDN).');
  if (ascii.length > MAX_DOMAIN_LENGTH) {
    throw new DomainVerifyError('too_long', `Domain exceeds ${MAX_DOMAIN_LENGTH} characters.`);
  }

  // 任何 IP 字面量都拒绝：域名体检不针对主机地址，否则内网就露出来了
  const ipKind = isIP(ascii);
  if (ipKind === 4) throw new DomainVerifyError('ip_literal', 'IP addresses are not allowed, use a domain name.');
  if (ipKind === 6 || ascii.includes(':')) {
    throw new DomainVerifyError('ipv6_literal', 'IPv6 literals are not allowed.');
  }

  const labels = ascii.split('.');
  if (labels.length < 2) throw new DomainVerifyError('single_label', 'Domain needs at least two labels (name + TLD).');
  for (const label of labels) {
    if (label.length === 0) throw new DomainVerifyError('invalid_chars', 'Domain contains an empty label.');
    if (label.length > MAX_LABEL_LENGTH) {
      throw new DomainVerifyError('label_too_long', `Label exceeds ${MAX_LABEL_LENGTH} characters.`);
    }
    if (!LABEL_PATTERN.test(label)) throw new DomainVerifyError('invalid_chars', `Invalid character in label "${label}".`);
    if (label.startsWith('-') || label.endsWith('-')) {
      throw new DomainVerifyError('label_hyphen', `Label "${label}" starts or ends with a hyphen.`);
    }
  }

  const tld = labels[labels.length - 1] as string;
  if (/^[0-9]+$/.test(tld)) throw new DomainVerifyError('numeric_tld', 'Top-level domain cannot be numeric.');
  // TLD 至少两位且以字母开头（IDN TLD 会以 xn-- 开头，同样是字母开头）
  if (tld.length < 2 || !/^[a-z]/.test(tld)) throw new DomainVerifyError('no_tld', 'Invalid top-level domain.');

  if (RESERVED_HOSTNAMES.has(ascii) || RESERVED_SUFFIXES.has(tld)) {
    throw new DomainVerifyError(
      RESERVED_SUFFIXES.has(tld) ? 'reserved_suffix' : 'localhost',
      `Domain "${ascii}" is a reserved or internal-only name.`,
    );
  }

  return ascii;
}

interface Cidr4 {
  readonly base: number;
  readonly bits: number;
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map((part) => Number(part));
  return (((parts[0] ?? 0) << 24) | ((parts[1] ?? 0) << 16) | ((parts[2] ?? 0) << 8) | (parts[3] ?? 0)) >>> 0;
}

function inCidr4(value: number, cidr: Cidr4): boolean {
  const mask = cidr.bits === 0 ? 0 : (~0 << (32 - cidr.bits)) >>> 0;
  return ((value & mask) >>> 0) === ((cidr.base & mask) >>> 0);
}

/** 不可路由 / 内网 / 保留的 IPv4 段。全部列出，漏一个就是 SSRF 缺口。 */
const BLOCKED_V4: readonly Cidr4[] = [
  { base: 0x00000000, bits: 8 }, // 0.0.0.0/8      "本网络"
  { base: 0x0a000000, bits: 8 }, // 10.0.0.0/8     私有
  { base: 0x64400000, bits: 10 }, // 100.64.0.0/10  CGNAT
  { base: 0x7f000000, bits: 8 }, // 127.0.0.0/8    环回
  { base: 0xa9fe0000, bits: 16 }, // 169.254.0.0/16 链路本地（云元数据服务就在这里）
  { base: 0xac100000, bits: 12 }, // 172.16.0.0/12  私有
  { base: 0xc0000000, bits: 24 }, // 192.0.0.0/24
  { base: 0xc0000200, bits: 24 }, // 192.0.2.0/24   文档
  { base: 0xc0586300, bits: 24 }, // 192.88.99.0/24 6to4 中继
  { base: 0xc0a80000, bits: 16 }, // 192.168.0.0/16 私有
  { base: 0xc6120000, bits: 15 }, // 198.18.0.0/15  基准测试
  { base: 0xc6336400, bits: 24 }, // 198.51.100.0/24 文档
  { base: 0xcb007100, bits: 24 }, // 203.0.113.0/24 文档
  { base: 0xe0000000, bits: 4 }, // 224.0.0.0/4    组播
  { base: 0xf0000000, bits: 4 }, // 240.0.0.0/4    保留（含 255.255.255.255）
];

/** IPv6 里内嵌的 IPv4 尾巴（`::ffff:1.2.3.4` / `64:ff9b::1.2.3.4`）要按 v4 规则再判一次。 */
function embeddedV4(v6: string): string | null {
  // 内嵌 v4 的写法一定带点号，取最后一组四段十进制即可
  const match = /[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}/.exec(v6);
  const candidate = match?.[0] ?? null;
  return candidate !== null && isIP(candidate) === 4 ? candidate : null;
}

/** 地址是否属于「不该被体检访问」的范围（内网、环回、链路本地、保留、组播、未指定）。 */
export function isPrivateAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) {
    const value = ipv4ToInt(address);
    return BLOCKED_V4.some((cidr) => inCidr4(value, cidr));
  }
  if (kind !== 6) return true; // 不是合法 IP 一律当危险处理

  const v6 = address.toLowerCase();
  const embedded = embeddedV4(v6);
  if (embedded !== null) return isPrivateAddress(embedded);
  if (v6 === '::' || v6 === '::1') return true;

  const first = parseInt((v6.split(':')[0] ?? '0') || '0', 16);
  if ((first & 0xfe00) === 0xfe00) return true; // fe80::/10 链路本地
  if ((first & 0xfc00) === 0xfc00) return true; // fc00::/7 唯一本地
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 组播
  if (first === 0x2001 && (v6.split(':')[1] ?? '') === 'db8') return true; // 2001:db8::/32 文档
  if (first === 0x2002) {
    // 6to4：后 32 位是内嵌 v4，按 v4 规则再判一次（写法带点号，直接复用 embeddedV4）
    const found = embeddedV4(v6);
    if (found !== null) return isPrivateAddress(found);
  }
  return false;
}

export interface ResolvedAddress {
  address: string;
  family?: number;
}

export type ResolveIpFn = (domain: string) => Promise<readonly ResolvedAddress[]>;

/** 默认解析器：A + AAAA（`all: true`，任一地址在内网就整体拒绝）。 */
export const defaultResolveIp: ResolveIpFn = async (domain) => {
  const records = await dnsPromises.lookup(domain, { all: true });
  return records.map((record) => ({ address: record.address, family: record.family }));
};

/**
 * 解析前的那道闸：域名解析出来的**每一个**地址都必须是公网。
 *
 * 只在 `normalizeTargetDomain` 通过之后调用；解析不到也拒绝（体检必须打得到目标才有意义，
 * 而且「解析不到」经常是 DNS rebinding 的第一帧）。
 */
export async function assertPublicResolution(
  domain: string,
  resolveIp: ResolveIpFn = defaultResolveIp,
): Promise<readonly ResolvedAddress[]> {
  let records: readonly ResolvedAddress[];
  try {
    records = await resolveIp(domain);
  } catch {
    throw new DomainVerifyError('unresolvable', `Domain "${domain}" does not resolve.`);
  }
  if (records.length === 0) throw new DomainVerifyError('unresolvable', `Domain "${domain}" does not resolve.`);
  for (const record of records) {
    if (isPrivateAddress(record.address)) {
      throw new DomainVerifyError(
        'private_address',
        `Domain "${domain}" resolves to non-public address (${record.address}).`,
      );
    }
  }
  return records;
}

/** 生成一次性的所有权令牌 `fcloud-verify=<32 位随机 hex>`。 */
export function createVerificationToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(16).toString('hex')}`;
}

export function isValidVerificationToken(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_PATTERN.test(token);
}

/** DNS TXT 解析结果形状（与 `dns.resolveTxt` 一致：每条记录是一组字符串块）。 */
export type ResolveTxtFn = (name: string) => Promise<readonly (readonly string[])[]>;
export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface VerifyOwnershipDeps {
  resolveTxt?: ResolveTxtFn;
  resolveIp?: ResolveIpFn;
  fetchFn?: FetchFn;
  timeoutMs?: number;
  /** 单次抓取的最大读取字节数，防止拿一个巨大的响应把 worker 拖住。 */
  maxBodyBytes?: number;
}

export type OwnershipFailureReason =
  | 'invalid_domain'
  | 'invalid_token'
  | 'private_address'
  | 'unresolvable'
  | 'timeout'
  | 'dns_error'
  | 'dns_not_found'
  | 'dns_mismatch'
  | 'network_error'
  | 'http_status'
  | 'token_mismatch'
  | 'cross_domain_redirect'
  | 'too_many_redirects';

export interface DomainOwnershipResult {
  verified: boolean;
  domain: string | null;
  method: DomainVerifyMethod;
  reason: OwnershipFailureReason | null;
  /** 人能看懂的说明（不含令牌明文以外的敏感内容；令牌本来就是用户自己配的）。 */
  detail: string;
}

export interface VerifyOwnershipInput {
  domain: unknown;
  method: DomainVerifyMethod;
  token: unknown;
  deps?: VerifyOwnershipDeps;
}

const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 3;
const DEFAULT_MAX_BODY_BYTES = 4_096;

class TimeoutError extends Error {}

async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new TimeoutError(`Timed out after ${ms}ms`));
    }, ms);
    // 不要因为一个定时器把进程留住（worker 里有大量短生命周期校验）
    timer.unref?.();
  });
  try {
    return await Promise.race([work(controller.signal), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function failure(
  method: DomainVerifyMethod,
  domain: string | null,
  reason: OwnershipFailureReason,
  detail: string,
): DomainOwnershipResult {
  return { verified: false, domain, method, reason, detail };
}

function normalizeTxtRecord(record: readonly string[]): string {
  // resolveTxt 返回每条记录的分块数组，拼回完整字符串再比对（长 TXT 会被切成 255 字节块）
  return record.join('').trim();
}

/** DNS TXT 校验：`_fcloud-verify.<domain>` 里必须有一条内容等于令牌。 */
async function verifyByDnsTxt(
  domain: string,
  token: string,
  deps: VerifyOwnershipDeps,
): Promise<DomainOwnershipResult> {
  const resolveTxt = deps.resolveTxt ?? ((name: string) => dnsPromises.resolveTxt(name));
  const recordName = `${VERIFY_TXT_PREFIX}.${domain}`;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let records: readonly (readonly string[])[];
  try {
    records = await withTimeout(() => Promise.resolve(resolveTxt(recordName)), timeoutMs);
  } catch (error) {
    if (error instanceof TimeoutError) return failure('dns_txt', domain, 'timeout', `DNS lookup for ${recordName} timed out.`);
    const code = (error as { code?: string } | null)?.code;
    if (code === 'ENOTFOUND' || code === 'ENODATA') {
      return failure('dns_txt', domain, 'dns_not_found', `No TXT record found at ${recordName}.`);
    }
    return failure('dns_txt', domain, 'dns_error', `DNS lookup for ${recordName} failed.`);
  }

  const values = records.map(normalizeTxtRecord);
  if (values.some((value) => value.toLowerCase() === token.toLowerCase())) {
    return {
      verified: true,
      domain,
      method: 'dns_txt',
      reason: null,
      detail: `TXT record at ${recordName} matches the verification token.`,
    };
  }
  return failure(
    'dns_txt',
    domain,
    values.length === 0 ? 'dns_not_found' : 'dns_mismatch',
    values.length === 0
      ? `No TXT record found at ${recordName}.`
      : `TXT record at ${recordName} does not match the verification token.`,
  );
}

/** 从 Location 里取出主机名；取不到就返回 null。 */
function redirectHostname(location: string, currentDomain: string): string | null {
  try {
    // 相对位置解析时以当前域名为基准（只关心主机名是否变化）
    const target = new URL(location, `https://${currentDomain}${WELL_KNOWN_PATH}`);
    return target.hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** well-known 文件校验：`https://<domain>/.well-known/fcloud-verify.txt` 内容必须等于令牌。 */
async function verifyByWellKnown(
  domain: string,
  token: string,
  deps: VerifyOwnershipDeps,
): Promise<DomainOwnershipResult> {
  const fetchFn = deps.fetchFn ?? ((url: string, init: RequestInit) => fetch(url, init));
  const resolveIp = deps.resolveIp ?? defaultResolveIp;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBodyBytes = deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  // 抓之前先确认它解析到的都是公网地址：一个授权过的域不能靠 DNS 把我们引到内网
  try {
    await withTimeout(() => assertPublicResolution(domain, resolveIp), timeoutMs);
  } catch (error) {
    if (error instanceof DomainVerifyError) {
      const reason: OwnershipFailureReason =
        error.code === 'private_address' ? 'private_address' : 'unresolvable';
      return failure('well_known', domain, reason, error.message);
    }
    if (error instanceof TimeoutError) {
      return failure('well_known', domain, 'timeout', `DNS lookup for ${domain} timed out.`);
    }
    return failure('well_known', domain, 'dns_error', `DNS lookup for ${domain} failed.`);
  }

  const url = `https://${domain}${WELL_KNOWN_PATH}`;
  let currentUrl = url;
  let redirects = 0;

  // 手动跟重定向：每一跳都要求同域、443，跳数封顶
  for (;;) {
    let response: Response;
    try {
      response = await withTimeout(
        (signal) =>
          fetchFn(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            signal,
            headers: { 'user-agent': 'fcloud-domain-verify/1.0', accept: 'text/plain' },
          }),
        timeoutMs,
      );
    } catch (error) {
      if (error instanceof TimeoutError) {
        return failure('well_known', domain, 'timeout', `Fetching ${url} timed out.`);
      }
      return failure('well_known', domain, 'network_error', `Fetching ${url} failed.`);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location === null) return failure('well_known', domain, 'http_status', `HTTP ${response.status} without Location.`);
      const hostname = redirectHostname(location, domain);
      if (hostname === null) return failure('well_known', domain, 'cross_domain_redirect', 'Redirect target is not a valid URL.');
      // 跨域重定向一律拒绝：授权只覆盖这一个域，跳出去就是越权
      if (hostname !== domain) {
        return failure('well_known', domain, 'cross_domain_redirect', `Refusing cross-domain redirect to ${hostname}.`);
      }
      redirects += 1;
      if (redirects > MAX_REDIRECTS) {
        return failure('well_known', domain, 'too_many_redirects', `More than ${MAX_REDIRECTS} redirects.`);
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    if (response.status !== 200) {
      return failure('well_known', domain, 'http_status', `Expected HTTP 200 from ${url}, got ${response.status}.`);
    }

    let body: string;
    try {
      const text = await withTimeout(async () => {
        const raw = await response.text();
        return raw;
      }, timeoutMs);
      body = text.slice(0, maxBodyBytes);
    } catch (error) {
      if (error instanceof TimeoutError) return failure('well_known', domain, 'timeout', `Reading ${url} timed out.`);
      return failure('well_known', domain, 'network_error', `Reading ${url} failed.`);
    }

    if (body.trim().toLowerCase() === token.toLowerCase()) {
      return {
        verified: true,
        domain,
        method: 'well_known',
        reason: null,
        detail: `${url} returns the verification token.`,
      };
    }
    return failure('well_known', domain, 'token_mismatch', `${url} does not return the verification token.`);
  }
}

/**
 * 校验域名所有权。**不抛异常**：所有失败都落成 `{ verified: false, reason }`，
 * 让调用方能把「拒绝原因」直接写进审计表（`blocked` 是滥用排查的关键留痕）。
 */
export async function verifyDomainOwnership(input: VerifyOwnershipInput): Promise<DomainOwnershipResult> {
  const method: DomainVerifyMethod = input.method;

  if (method !== 'dns_txt' && method !== 'well_known') {
    return failure(method ?? 'dns_txt', null, 'invalid_domain', 'Unsupported verification method.');
  }
  if (!isValidVerificationToken(input.token)) {
    return failure(method, null, 'invalid_token', `Verification token must match ${TOKEN_PREFIX}<32 hex>.`);
  }

  let domain: string;
  try {
    domain = normalizeTargetDomain(input.domain);
  } catch (error) {
    if (error instanceof DomainVerifyError) return failure(method, null, 'invalid_domain', error.message);
    return failure(method, null, 'invalid_domain', 'Domain could not be validated.');
  }

  return method === 'dns_txt'
    ? verifyByDnsTxt(domain, input.token, input.deps ?? {})
    : verifyByWellKnown(domain, input.token, input.deps ?? {});
}

/** 授权有效期（报告 4.5：7 天）。收回授权后下一轮扫描必须重查，不能沿用旧结果。 */
export const AUTHORIZATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 由「刚验证通过」的时刻算出有效期终点。 */
export function authorizationExpiry(verifiedAt: Date): Date {
  return new Date(verifiedAt.getTime() + AUTHORIZATION_TTL_MS);
}

/** 授权是否仍然有效（未过期）。每轮扫描前都要调一次。 */
export function isAuthorizationActive(
  row: { verifiedAt: Date | null; expiresAt: Date | null },
  now: Date = new Date(),
): boolean {
  if (row.verifiedAt === null || row.expiresAt === null) return false;
  return row.expiresAt.getTime() > now.getTime();
}
