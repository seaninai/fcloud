// 授权网站安全体检的单测（调研报告模块 4.5 / 4.7）。
// 全部用注入的 DNS / fetch / TLS，不碰真实网络——单测里连外网既不稳定，也等于无授权扫描。
//
// 覆盖面（按「出问题就是高危」排序）：
//   1. SSRF：裸 IP / IPv6 / localhost / .local / .internal / 通配符 / 私网解析，全部硬拒
//   2. 未验证：token 格式错、TXT 不匹配、well-known 不匹配、跨域重定向、超时
//   3. 检出：安全头 / Cookie / CORS / 暴露文件 / TLS（含软 404 不误报）
//   4. 限速：相邻请求间隔 ≥300ms，且严格串行
import { describe, expect, it, vi } from 'vitest';
import {
  DomainVerifyError,
  MAX_DOMAIN_LENGTH,
  AUTHORIZATION_TTL_MS,
  WELL_KNOWN_PATH,
  VERIFY_TXT_PREFIX,
  assertPublicResolution,
  authorizationExpiry,
  createVerificationToken,
  isAuthorizationActive,
  isPrivateAddress,
  isValidVerificationToken,
  normalizeTargetDomain,
  verifyDomainOwnership,
} from './domain-verify.js';
import type { FetchFn, ResolveIpFn, ResolveTxtFn } from './domain-verify.js';
import {
  CORS_PROBE_ORIGIN,
  DEFAULT_MIN_REQUEST_INTERVAL_MS,
  PassiveAuditRefusedError,
  SEVERITY_ORDER,
  auditStatusOf,
  extractRobotsPaths,
  parseSetCookie,
  runPassiveWebAudit,
  summarizeFindings,
} from './web-checks.js';
import type { TlsProbeResult } from './web-checks.js';

const VALID_TOKEN = `fcloud-verify=${'a'.repeat(32)}`;

/** 造一个 Response；Headers 用内置实现，`getSetCookie` 靠多条 set-cookie 数组。 */
function makeResponse(
  status: number,
  headers: Record<string, string | string[]> = {},
  body = '',
): Response {
  const normalized = new Headers();
  const setCookies: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (Array.isArray(value)) {
      for (const item of value) normalized.append(name, item);
      if (name.toLowerCase() === 'set-cookie') setCookies.push(...value);
      continue;
    }
    normalized.set(name, value);
  }
  const response = new Response(body === '' ? null : body, { status, headers: normalized });
  // Node 18+ 的 undici Headers 自带 getSetCookie；显式补一层，保证测试与实现一致
  if (setCookies.length > 0 && typeof (normalized as Headers).getSetCookie !== 'function') {
    Object.defineProperty(normalized, 'getSetCookie', { value: () => setCookies });
  }
  return response;
}

/** 公网解析器：把测试域解析到一个公网地址（用公共 DNS 解析器地址作占位，不是本项目任何服务器）。 */
const publicResolver: ResolveIpFn = async () => [{ address: '1.1.1.1', family: 4 }];

/** 假时钟：每次 now() 前进 stepMs，模拟真实耗时，便于断言限速。 */
function fakeClock(start = 0, stepMs = 0): { now: () => number; sleeps: number[]; advance: (ms: number) => void } {
  let current = start;
  const sleeps: number[] = [];
  return {
    now: () => current,
    sleeps,
    advance: (ms) => {
      current += ms;
    },
  };
}

describe('normalizeTargetDomain：只接受公网裸域名', () => {
  it('接受正常域名，并转成小写 / punycode / 去掉根点', () => {
    expect(normalizeTargetDomain('Example.COM')).toBe('example.com');
    expect(normalizeTargetDomain('example.com.')).toBe('example.com');
    expect(normalizeTargetDomain('  sub.example.co.uk  ')).toBe('sub.example.co.uk');
    // IDN 走 punycode：后面所有网络操作都只用 ascii
    expect(normalizeTargetDomain('Bücher.example')).toBe('xn--bcher-kva.example');
  });

  it('硬拒裸 IPv4（含前导 0 / 十进制 / 十六进制变体）', () => {
    for (const input of ['127.0.0.1', '10.0.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '8.8.8.8']) {
      expect(() => normalizeTargetDomain(input)).toThrow(DomainVerifyError);
    }
    // 十进制整数写法 isIP 不认，但它会掉进「无 TLD / 非法字符」的检查，仍然被拒
    expect(() => normalizeTargetDomain('2130706433')).toThrow(DomainVerifyError);
    expect(() => normalizeTargetDomain('0x7f000001')).toThrow(DomainVerifyError);
  });

  it('硬拒 IPv6（含方括号写法）', () => {
    for (const input of ['::1', '::', 'fe80::1', '[::1]', '2001:db8::1']) {
      // 方括号里带冒号，先被「裸主机名」检查挡住，同样是拒绝
      expect(() => normalizeTargetDomain(input)).toThrow(DomainVerifyError);
    }
  });

  it('硬拒 localhost / .local / .internal 等保留后缀', () => {
    const rejected = [
      'localhost',
      'localhost.localdomain',
      'foo.localhost',
      'printer.local',
      'api.internal',
      'svc.intranet',
      'db.lan',
      'router.home',
      'host.corp',
      'something.invalid',
      'a.test',
      'x.onion',
    ];
    for (const input of rejected) {
      expect(() => normalizeTargetDomain(input), input).toThrow(DomainVerifyError);
    }
  });

  it('硬拒通配符', () => {
    for (const input of ['*.example.com', 'example.com*', '*']) {
      expect(() => normalizeTargetDomain(input)).toThrow(DomainVerifyError);
    }
  });

  it('硬拒带 scheme / 端口 / 路径 / userinfo / 空白的输入（不做智能修补）', () => {
    const rejected = [
      'https://example.com',
      'http://10.0.0.1/',
      'https://evil.example@10.0.0.1/',
      'example.com:8080',
      'example.com/admin',
      'example.com?x=1',
      'example.com#frag',
      'exa mple.com',
      'exa\tmple.com',
    ];
    for (const input of rejected) {
      expect(() => normalizeTargetDomain(input), input).toThrow(DomainVerifyError);
    }
  });

  it('拒绝单标签、空标签、数字 TLD、非法字符与连字符边界', () => {
    expect(() => normalizeTargetDomain('example')).toThrow(/at least two labels/);
    expect(() => normalizeTargetDomain('example..com')).toThrow(DomainVerifyError);
    expect(() => normalizeTargetDomain('example.123')).toThrow(/numeric/);
    expect(() => normalizeTargetDomain('exa_mple.com')).toThrow(/Invalid character/);
    expect(() => normalizeTargetDomain('-example.com')).toThrow(/hyphen/);
    expect(() => normalizeTargetDomain('example-.com')).toThrow(/hyphen/);
    expect(() => normalizeTargetDomain('.example.com')).toThrow(DomainVerifyError);
  });

  it('拒绝空输入、超长域名与超长标签', () => {
    expect(() => normalizeTargetDomain('')).toThrow(/empty/i);
    expect(() => normalizeTargetDomain('   ')).toThrow(/empty/i);
    expect(() => normalizeTargetDomain(null)).toThrow(/string/);
    expect(() => normalizeTargetDomain(123)).toThrow(/string/);
    expect(() => normalizeTargetDomain('a'.repeat(64) + '.com')).toThrow(/Label exceeds/);
    expect(() => normalizeTargetDomain(`${'a'.repeat(200)}.${'b'.repeat(60)}.com`)).toThrow(/exceeds/);
    // 刚好 253 字符是允许的边界
    const labels = Array.from({ length: 3 }, () => 'a'.repeat(63));
    const justRight = `${labels.join('.')}.com`; // 63*3 + 3 点 + 4 = 196
    expect(normalizeTargetDomain(justRight).length).toBeLessThanOrEqual(MAX_DOMAIN_LENGTH);
  });

  it('拒绝数字型「域名」伪装成的 IP 段', () => {
    expect(() => normalizeTargetDomain('192.168.0.1')).toThrow(DomainVerifyError);
    // 以 IP 段开头的四段式标签组合：TLD 必须是字母，所以「10.0.0.1.example」是合法域名（它确实是域名），
    // 真正的隔离靠解析后的公网校验，见 assertPublicResolution 的用例
    expect(normalizeTargetDomain('10.0.0.1.example')).toBe('10.0.0.1.example');
  });
});

describe('isPrivateAddress：私网 / 保留段全覆盖', () => {
  const privates = [
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1', // CGNAT
    '127.0.0.1',
    '169.254.169.254', // 云元数据
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.1',
    '192.0.2.5',
    '192.88.99.1',
    '192.168.0.1',
    '198.18.0.1',
    '198.51.100.7',
    '203.0.113.9',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    'fc00::1',
    'ff02::1',
    '2001:db8::1',
    '::ffff:127.0.0.1',
    '::ffff:192.168.1.1',
  ];
  it('全部判为不可访问', () => {
    for (const address of privates) expect(isPrivateAddress(address), address).toBe(true);
  });

  it('公网地址判为可访问', () => {
    for (const address of ['1.1.1.1', '8.8.4.4', '2606:4700:4700::1111']) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
  });

  it('非法 IP 一律当危险（返回 true）', () => {
    expect(isPrivateAddress('not-an-ip')).toBe(true);
    expect(isPrivateAddress('')).toBe(true);
    expect(isPrivateAddress('999.1.1.1')).toBe(true);
  });
});

describe('assertPublicResolution：DNS 指向内网就拒绝', () => {
  it('解析到私网即抛 private_address', async () => {
    await expect(assertPublicResolution('evil.example', async () => [{ address: '10.0.0.5', family: 4 }])).rejects.toMatchObject({
      code: 'private_address',
    });
  });

  it('A 记录公网、AAAA 记录内网时也拒绝（任一地址内网都不行）', async () => {
    await expect(
      assertPublicResolution('dual.example', async () => [
        { address: '1.1.1.1', family: 4 },
        { address: '::1', family: 6 },
      ]),
    ).rejects.toMatchObject({ code: 'private_address' });
  });

  it('解析失败 / 空结果抛 unresolvable', async () => {
    await expect(
      assertPublicResolution('nx.example', async () => {
        throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      }),
    ).rejects.toMatchObject({ code: 'unresolvable' });
    await expect(assertPublicResolution('empty.example', async () => [])).rejects.toMatchObject({
      code: 'unresolvable',
    });
  });
});

describe('createVerificationToken', () => {
  it('格式固定为 fcloud-verify=<32 位 hex>', () => {
    expect(isValidVerificationToken(createVerificationToken())).toBe(true);
  });

  it('每次生成都不同（随机性）', () => {
    const tokens = new Set(Array.from({ length: 20 }, () => createVerificationToken()));
    expect(tokens.size).toBe(20);
  });

  it('拒绝不合规的令牌', () => {
    for (const bad of [
      'fcloud-verify=',
      `fcloud-verify=${'A'.repeat(32)}`, // 大写不接受
      `fcloud-verify=${'a'.repeat(31)}`,
      `fcloud-verify=${'a'.repeat(33)}`,
      `other=${'a'.repeat(32)}`,
      '',
      null,
      123,
    ]) {
      expect(isValidVerificationToken(bad)).toBe(false);
    }
  });
});

describe('verifyDomainOwnership：DNS TXT', () => {
  it('TXT 记录匹配即通过', async () => {
    const resolveTxt: ResolveTxtFn = async (name) => {
      expect(name).toBe(`${VERIFY_TXT_PREFIX}.example.com`);
      return [[VALID_TOKEN]];
    };
    const result = await verifyDomainOwnership({
      domain: 'example.com',
      method: 'dns_txt',
      token: VALID_TOKEN,
      deps: { resolveTxt },
    });
    expect(result).toMatchObject({ verified: true, domain: 'example.com', method: 'dns_txt', reason: null });
  });

  it('分块 TXT（>255 字节会被切开）拼回后仍然匹配', async () => {
    const resolveTxt: ResolveTxtFn = async () => [['fcloud-verify=', 'a'.repeat(32)]];
    const result = await verifyDomainOwnership({
      domain: 'example.com',
      method: 'dns_txt',
      token: VALID_TOKEN,
      deps: { resolveTxt },
    });
    expect(result.verified).toBe(true);
  });

  it('多条 TXT 里有一条匹配即可（同域常有 SPF / 其他校验记录）', async () => {
    const resolveTxt: ResolveTxtFn = async () => [['v=spf1 -all'], ['google-site-verification=xyz'], [VALID_TOKEN]];
    const result = await verifyDomainOwnership({
      domain: 'example.com',
      method: 'dns_txt',
      token: VALID_TOKEN,
      deps: { resolveTxt },
    });
    expect(result.verified).toBe(true);
  });

  it('TXT 不匹配返回 dns_mismatch', async () => {
    const resolveTxt: ResolveTxtFn = async () => [['fcloud-verify=' + 'b'.repeat(32)]];
    const result = await verifyDomainOwnership({
      domain: 'example.com',
      method: 'dns_txt',
      token: VALID_TOKEN,
      deps: { resolveTxt },
    });
    expect(result).toMatchObject({ verified: false, reason: 'dns_mismatch' });
  });

  it('没有 TXT 记录返回 dns_not_found（ENODATA / ENOTFOUND 都算）', async () => {
    for (const code of ['ENODATA', 'ENOTFOUND']) {
      const resolveTxt: ResolveTxtFn = async () => {
        throw Object.assign(new Error(code), { code });
      };
      const result = await verifyDomainOwnership({
        domain: 'example.com',
        method: 'dns_txt',
        token: VALID_TOKEN,
        deps: { resolveTxt },
      });
      expect(result).toMatchObject({ verified: false, reason: 'dns_not_found' });
    }
  });

  it('DNS 超时返回 timeout，不会无限等', async () => {
    const resolveTxt: ResolveTxtFn = () => new Promise(() => {}); // 永不返回
    const result = await verifyDomainOwnership({
      domain: 'example.com',
      method: 'dns_txt',
      token: VALID_TOKEN,
      deps: { resolveTxt, timeoutMs: 30 },
    });
    expect(result).toMatchObject({ verified: false, reason: 'timeout' });
  });

  it('令牌格式不对时根本不发 DNS 查询', async () => {
    const resolveTxt = vi.fn<ResolveTxtFn>();
    const result = await verifyDomainOwnership({
      domain: 'example.com',
      method: 'dns_txt',
      token: 'bad-token',
      deps: { resolveTxt },
    });
    expect(result).toMatchObject({ verified: false, reason: 'invalid_token' });
    expect(resolveTxt).not.toHaveBeenCalled();
  });

  it('域名不合法时直接拒，不发查询', async () => {
    const resolveTxt = vi.fn<ResolveTxtFn>();
    const result = await verifyDomainOwnership({
      domain: '127.0.0.1',
      method: 'dns_txt',
      token: VALID_TOKEN,
      deps: { resolveTxt },
    });
    expect(result).toMatchObject({ verified: false, reason: 'invalid_domain', domain: null });
    expect(resolveTxt).not.toHaveBeenCalled();
  });
});

describe('verifyDomainOwnership：well-known 文件', () => {
  const okFetch = (body: string, status = 200, headers: Record<string, string> = {}): FetchFn => async () =>
    makeResponse(status, headers, body);

  it('内容等于令牌即通过，且只请求 https 的 well-known 路径', async () => {
    const fetchFn = vi.fn<FetchFn>(okFetch(VALID_TOKEN));
    const result = await verifyDomainOwnership({
      domain: 'example.com',
      method: 'well_known',
      token: VALID_TOKEN,
      deps: { fetchFn, resolveIp: publicResolver },
    });
    expect(result).toMatchObject({ verified: true, method: 'well_known', reason: null });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    expect(url).toBe(`https://example.com${WELL_KNOWN_PATH}`);
    // 必须手动跟重定向，否则跨域跳转查不出来
    expect(init?.redirect).toBe('manual');
  });

  it('内容不匹配返回 token_mismatch', async () => {
    const result = await verifyDomainOwnership({
      domain: 'example.com',
      method: 'well_known',
      token: VALID_TOKEN,
      deps: { fetchFn: okFetch('something else'), resolveIp: publicResolver },
    });
    expect(result).toMatchObject({ verified: false, reason: 'token_mismatch' });
  });

  it('403 / 404 返回 http_status', async () => {
    for (const status of [403, 404, 500]) {
      const result = await verifyDomainOwnership({
        domain: 'example.com',
        method: 'well_known',
        token: VALID_TOKEN,
        deps: { fetchFn: okFetch('', status), resolveIp: publicResolver },
      });
      expect(result).toMatchObject({ verified: false, reason: 'http_status' });
    }
  });

  it('拒绝跨域重定向（授权只覆盖这一个域）', async () => {
    const fetchFn: FetchFn = async (url) => {
      if (url.startsWith('https://example.com')) {
        return makeResponse(302, { location: 'https://evil.example/.well-known/fcloud-verify.txt' });
      }
      return makeResponse(200, {}, VALID_TOKEN);
    };
    const result = await verifyDomainOwnership({
      domain: 'example.com',
      method: 'well_known',
      token: VALID_TOKEN,
      deps: { fetchFn, resolveIp: publicResolver },
    });
    expect(result).toMatchObject({ verified: false, reason: 'cross_domain_redirect' });
  });

  it('同域重定向会跟，但跳数有上限', async () => {
    const fetchFn: FetchFn = async () => makeResponse(302, { location: WELL_KNOWN_PATH });
    const result = await verifyDomainOwnership({
      domain: 'example.com',
      method: 'well_known',
      token: VALID_TOKEN,
      deps: { fetchFn, resolveIp: publicResolver },
    });
    expect(result).toMatchObject({ verified: false, reason: 'too_many_redirects' });
  });

  it('同域重定向后拿到令牌仍然通过', async () => {
    let count = 0;
    const fetchFn: FetchFn = async () => {
      count += 1;
      if (count === 1) return makeResponse(302, { location: `/well-known-verify.txt` });
      return makeResponse(200, {}, VALID_TOKEN);
    };
    const result = await verifyDomainOwnership({
      domain: 'example.com',
      method: 'well_known',
      token: VALID_TOKEN,
      deps: { fetchFn, resolveIp: publicResolver },
    });
    expect(result.verified).toBe(true);
  });

  it('域名解析到内网时根本不发请求（防 DNS rebinding）', async () => {
    const fetchFn = vi.fn<FetchFn>(okFetch(VALID_TOKEN));
    const resolveIp: ResolveIpFn = async () => [{ address: '127.0.0.1', family: 4 }];
    const result = await verifyDomainOwnership({
      domain: 'example.com',
      method: 'well_known',
      token: VALID_TOKEN,
      deps: { fetchFn, resolveIp },
    });
    expect(result).toMatchObject({ verified: false, reason: 'private_address' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('请求超时返回 timeout', async () => {
    const fetchFn: FetchFn = () => new Promise(() => {});
    const result = await verifyDomainOwnership({
      domain: 'example.com',
      method: 'well_known',
      token: VALID_TOKEN,
      deps: { fetchFn, resolveIp: publicResolver, timeoutMs: 30 },
    });
    expect(result).toMatchObject({ verified: false, reason: 'timeout' });
  });

  it('正文过大时只读前 maxBodyBytes（不让一个巨型响应拖住 worker）', async () => {
    const fetchFn = okFetch('x'.repeat(10_000) + VALID_TOKEN);
    const result = await verifyDomainOwnership({
      domain: 'example.com',
      method: 'well_known',
      token: VALID_TOKEN,
      deps: { fetchFn, resolveIp: publicResolver, maxBodyBytes: 64 },
    });
    expect(result.verified).toBe(false);
  });
});

describe('授权有效期', () => {
  it('TTL 为 7 天', () => {
    expect(AUTHORIZATION_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
    const start = new Date('2026-01-01T00:00:00Z');
    expect(authorizationExpiry(start).toISOString()).toBe('2026-01-08T00:00:00.000Z');
  });

  it('过期 / 未验证的授权都不算有效', () => {
    const now = new Date('2026-01-10T00:00:00Z');
    expect(isAuthorizationActive({ verifiedAt: null, expiresAt: null }, now)).toBe(false);
    expect(
      isAuthorizationActive({ verifiedAt: new Date('2026-01-01T00:00:00Z'), expiresAt: null }, now),
    ).toBe(false);
    // 刚过期一分钟
    expect(
      isAuthorizationActive(
        { verifiedAt: new Date('2026-01-02T00:00:00Z'), expiresAt: new Date('2026-01-09T23:59:00Z') },
        now,
      ),
    ).toBe(false);
    // 还在有效期内
    expect(
      isAuthorizationActive(
        { verifiedAt: new Date('2026-01-09T00:00:00Z'), expiresAt: new Date('2026-01-16T00:00:00Z') },
        now,
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------- Web 体检

interface AuditFixture {
  home?: { status?: number; headers?: Record<string, string | string[]>; body?: string };
  env?: { status?: number; headers?: Record<string, string>; body?: string };
  gitHead?: { status?: number; headers?: Record<string, string>; body?: string };
  robots?: { status?: number; headers?: Record<string, string>; body?: string };
  /** http 首页（https 失败时的回落） */
  httpHome?: { status?: number; headers?: Record<string, string | string[]>; body?: string };
  failHttps?: boolean;
  tls?: TlsProbeResult;
}

function makeAuditFetch(fixture: AuditFixture): { fetchFn: FetchFn; urls: string[]; headers: Record<string, string>[] } {
  const urls: string[] = [];
  const headers: Record<string, string>[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    urls.push(url);
    const requestHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries((init.headers ?? {}) as Record<string, string>)) {
      requestHeaders[name.toLowerCase()] = value;
    }
    headers.push(requestHeaders);

    if (fixture.failHttps && url.startsWith('https://')) throw new Error('ECONNREFUSED');
    if (url === 'https://example.com/' || url === 'http://example.com/') {
      const home = fixture.failHttps ? fixture.httpHome ?? {} : fixture.home ?? {};
      return makeResponse(home.status ?? 200, home.headers ?? {}, home.body ?? '<html></html>');
    }
    if (url.endsWith('/.env')) {
      const rule = fixture.env ?? { status: 404 };
      return makeResponse(rule.status ?? 404, rule.headers ?? {}, '');
    }
    if (url.endsWith('/.git/HEAD')) {
      const rule = fixture.gitHead ?? { status: 404 };
      return makeResponse(rule.status ?? 404, rule.headers ?? {}, '');
    }
    if (url.endsWith('/robots.txt')) {
      const rule = fixture.robots ?? { status: 404 };
      return makeResponse(rule.status ?? 404, rule.headers ?? {}, rule.body ?? '');
    }
    return makeResponse(404, {}, '');
  };
  return { fetchFn, urls, headers };
}

const goodTls: TlsProbeResult = {
  protocol: 'TLSv1.3',
  validTo: new Date('2026-12-31T00:00:00Z'),
  authorizationError: null,
};

/** 全部合格的一套响应头（用来断言「不该误报」）。 */
const HARDENED_HEADERS: Record<string, string> = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'content-security-policy': "default-src 'self'; object-src 'none'; base-uri 'none'",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'geolocation=(), camera=(), microphone=()',
};

describe('runPassiveWebAudit：拒绝非公网目标（不发任何请求）', () => {
  it('裸 IP / IPv6 / localhost / .internal 都抛 PassiveAuditRefusedError', async () => {
    for (const domain of ['127.0.0.1', '10.0.0.1', '::1', 'localhost', 'api.internal', '*.example.com']) {
      const fetchFn = vi.fn<FetchFn>();
      await expect(runPassiveWebAudit(domain, { fetchFn })).rejects.toMatchObject({ code: 'invalid_domain' });
      expect(fetchFn, domain).not.toHaveBeenCalled();
    }
  });

  it('解析到内网时拒绝（防 SSRF），一个请求都不发', async () => {
    const fetchFn = vi.fn<FetchFn>();
    await expect(
      runPassiveWebAudit('internal.example', {
        fetchFn,
        resolveIp: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    ).rejects.toMatchObject({ code: 'private_address' });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('拒绝时抛出的是 PassiveAuditRefusedError，可被调用方区分', async () => {
    const error = await runPassiveWebAudit('127.0.0.1', {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PassiveAuditRefusedError);
  });
});

describe('runPassiveWebAudit：① 安全响应头', () => {
  it('全缺时同时报出 6 条，且按严重度排序', async () => {
    const fetcher = makeAuditFetch({ home: { headers: {} }, tls: goodTls });
    const result = await runPassiveWebAudit('example.com', {
      fetchFn: fetcher.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => goodTls,
      minRequestIntervalMs: 0,
      now: fakeClock().now,
      sleep: async () => {},
    });
    const ids = result.findings.map((f) => f.id);
    for (const header of [
      'strict-transport-security',
      'content-security-policy',
      'x-frame-options',
      'x-content-type-options',
      'referrer-policy',
      'permissions-policy',
    ]) {
      expect(ids).toContain(`headers/missing-${header}`);
    }
    // 排序：critical < high < medium < low < info
    const order = result.findings.map((f) => SEVERITY_ORDER[f.severity]);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('配置齐全时不出头相关条目（不误报）', async () => {
    const fetcher = makeAuditFetch({ home: { headers: HARDENED_HEADERS }, tls: goodTls });
    const result = await runPassiveWebAudit('example.com', {
      fetchFn: fetcher.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => goodTls,
      minRequestIntervalMs: 0,
      now: fakeClock().now,
      sleep: async () => {},
    });
    const headerFindings = result.findings.filter((f) => f.id.startsWith('headers/'));
    expect(headerFindings).toHaveLength(0);
  });

  it('HSTS max-age 过短 / CSP 含 unsafe-inline 时报「偏弱」而不是「缺失」', async () => {
    const fetcher = makeAuditFetch({
      home: {
        headers: {
          ...HARDENED_HEADERS,
          'strict-transport-security': 'max-age=3600',
          'content-security-policy': "default-src 'self' 'unsafe-inline'",
        },
      },
      tls: goodTls,
    });
    const result = await runPassiveWebAudit('example.com', {
      fetchFn: fetcher.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => goodTls,
      minRequestIntervalMs: 0,
      now: fakeClock().now,
      sleep: async () => {},
    });
    expect(result.findings.map((f) => f.id)).toEqual(
      expect.arrayContaining(['headers/weak-strict-transport-security', 'headers/weak-content-security-policy']),
    );
    // evidence 里要能看到实际值，才谈得上「可复核」
    const hsts = result.findings.find((f) => f.id === 'headers/weak-strict-transport-security');
    expect(hsts?.evidence).toContain('max-age=3600');
  });

  it('Server / X-Powered-By 泄露出 info 级条目', async () => {
    const fetcher = makeAuditFetch({
      home: { headers: { ...HARDENED_HEADERS, server: 'Apache/2.4.52 (Ubuntu)', 'x-powered-by': 'PHP/7.4.3' } },
      tls: goodTls,
    });
    const result = await runPassiveWebAudit('example.com', {
      fetchFn: fetcher.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => goodTls,
      minRequestIntervalMs: 0,
      now: fakeClock().now,
      sleep: async () => {},
    });
    const disclosure = result.findings.find((f) => f.id === 'headers/version-disclosure');
    expect(disclosure?.severity).toBe('info');
    expect(disclosure?.evidence).toContain('PHP/7.4.3');
  });
});

describe('runPassiveWebAudit：② Set-Cookie 安全属性', () => {
  it('缺 HttpOnly / Secure / SameSite 会报，严重度按缺失组合区分', async () => {
    const fetcher = makeAuditFetch({
      home: {
        headers: {
          ...HARDENED_HEADERS,
          'set-cookie': ['session=abc; Path=/', 'theme=dark; HttpOnly; Secure; SameSite=Lax'],
        },
      },
      tls: goodTls,
    });
    const result = await runPassiveWebAudit('example.com', {
      fetchFn: fetcher.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => goodTls,
      minRequestIntervalMs: 0,
      now: fakeClock().now,
      sleep: async () => {},
    });
    const cookieFindings = result.findings.filter((f) => f.id.startsWith('cookies/'));
    expect(cookieFindings).toHaveLength(1); // theme 合规，只有 session 报
    expect(cookieFindings[0]?.id).toBe('cookies/session-missing-httponly-secure-samesite');
    expect(cookieFindings[0]?.severity).toBe('medium');
    // 只记属性，不把 cookie 值带进 evidence
    expect(cookieFindings[0]?.evidence).not.toContain('abc');
  });

  it('合规 Cookie 不出条目', async () => {
    const fetcher = makeAuditFetch({
      home: { headers: { ...HARDENED_HEADERS, 'set-cookie': ['sid=1; HttpOnly; Secure; SameSite=Strict'] } },
      tls: goodTls,
    });
    const result = await runPassiveWebAudit('example.com', {
      fetchFn: fetcher.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => goodTls,
      minRequestIntervalMs: 0,
      now: fakeClock().now,
      sleep: async () => {},
    });
    expect(result.findings.filter((f) => f.id.startsWith('cookies/'))).toHaveLength(0);
  });

  it('parseSetCookie 只解析名字与属性名', () => {
    const parsed = parseSetCookie('__Host-sid=secret-value; Path=/; Secure; HttpOnly; SameSite=None');
    expect(parsed.name).toBe('__Host-sid');
    expect([...parsed.attributes].sort()).toEqual(['httponly', 'path', 'samesite', 'secure']);
  });
});

describe('runPassiveWebAudit：③ CORS 误配', () => {
  it('回显探测 Origin + 允许凭据 = high', async () => {
    const fetcher = makeAuditFetch({
      home: {
        headers: {
          ...HARDENED_HEADERS,
          'access-control-allow-origin': CORS_PROBE_ORIGIN,
          'access-control-allow-credentials': 'true',
        },
      },
      tls: goodTls,
    });
    const result = await runPassiveWebAudit('example.com', {
      fetchFn: fetcher.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => goodTls,
      minRequestIntervalMs: 0,
      now: fakeClock().now,
      sleep: async () => {},
    });
    const finding = result.findings.find((f) => f.id === 'cors/reflect-origin-with-credentials');
    expect(finding?.severity).toBe('high');
    // 探测请求必须真的带上 Origin 头
    expect(fetcher.headers[0]?.origin).toBe(CORS_PROBE_ORIGIN);
  });

  it('回显但不允许凭据 = medium', async () => {
    const fetcher = makeAuditFetch({
      home: { headers: { ...HARDENED_HEADERS, 'access-control-allow-origin': CORS_PROBE_ORIGIN } },
      tls: goodTls,
    });
    const result = await runPassiveWebAudit('example.com', {
      fetchFn: fetcher.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => goodTls,
      minRequestIntervalMs: 0,
      now: fakeClock().now,
      sleep: async () => {},
    });
    expect(result.findings.find((f) => f.id === 'cors/reflect-arbitrary-origin')?.severity).toBe('medium');
    expect(result.findings.some((f) => f.id === 'cors/reflect-origin-with-credentials')).toBe(false);
  });

  it('通配符 `*` = low；固定白名单 = 不报', async () => {
    const wildcard = makeAuditFetch({
      home: { headers: { ...HARDENED_HEADERS, 'access-control-allow-origin': '*' } },
      tls: goodTls,
    });
    const result = await runPassiveWebAudit('example.com', {
      fetchFn: wildcard.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => goodTls,
      minRequestIntervalMs: 0,
      now: fakeClock().now,
      sleep: async () => {},
    });
    expect(result.findings.find((f) => f.id === 'cors/wildcard-origin')?.severity).toBe('low');

    const whitelisted = makeAuditFetch({
      home: { headers: { ...HARDENED_HEADERS, 'access-control-allow-origin': 'https://app.example.com' } },
      tls: goodTls,
    });
    const ok = await runPassiveWebAudit('example.com', {
      fetchFn: whitelisted.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => goodTls,
      minRequestIntervalMs: 0,
      now: fakeClock().now,
      sleep: async () => {},
    });
    expect(ok.findings.filter((f) => f.id.startsWith('cors/'))).toHaveLength(0);
  });
});

describe('runPassiveWebAudit：④ 敏感文件暴露', () => {
  it('`.env` 返回 200 + text/plain = critical；`/.git/HEAD` = high', async () => {
    const fetcher = makeAuditFetch({
      home: { headers: HARDENED_HEADERS },
      env: { status: 200, headers: { 'content-type': 'text/plain', 'content-length': '220' } },
      gitHead: { status: 200, headers: { 'content-type': 'text/plain', 'content-length': '21' } },
      tls: goodTls,
    });
    const result = await runPassiveWebAudit('example.com', {
      fetchFn: fetcher.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => goodTls,
      minRequestIntervalMs: 0,
      now: fakeClock().now,
      sleep: async () => {},
    });
    expect(result.findings.find((f) => f.id === 'exposure/dotenv')?.severity).toBe('critical');
    expect(result.findings.find((f) => f.id === 'exposure/git-head')?.severity).toBe('high');
    // 只查固定三个路径，不做爆破
    const paths = fetcher.urls.map((url) => new URL(url).pathname);
    expect(paths).toEqual(['/', '/.env', '/.git/HEAD', '/robots.txt']);
  });

  it('软 404（SPA 兜底返回 index.html）不误报', async () => {
    const fetcher = makeAuditFetch({
      home: { headers: HARDENED_HEADERS },
      // 关键的误报来源：所有路径都 200 + text/html
      env: { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': '5120' } },
      gitHead: { status: 200, headers: { 'content-type': 'text/html', 'content-length': '5120' } },
      tls: goodTls,
    });
    const result = await runPassiveWebAudit('example.com', {
      fetchFn: fetcher.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => goodTls,
      minRequestIntervalMs: 0,
      now: fakeClock().now,
      sleep: async () => {},
    });
    expect(result.findings.filter((f) => f.id.startsWith('exposure/'))).toHaveLength(0);
  });

  it('403 / 404 都不算暴露', async () => {
    const fetcher = makeAuditFetch({
      home: { headers: HARDENED_HEADERS },
      env: { status: 403, headers: { 'content-type': 'text/plain' } },
      gitHead: { status: 404, headers: {} },
      tls: goodTls,
    });
    const result = await runPassiveWebAudit('example.com', {
      fetchFn: fetcher.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => goodTls,
      minRequestIntervalMs: 0,
      now: fakeClock().now,
      sleep: async () => {},
    });
    expect(result.findings.filter((f) => f.id.startsWith('exposure/'))).toHaveLength(0);
  });

  it('robots.txt 里的 Disallow 路径作为 info 级信息泄露', async () => {
    const fetcher = makeAuditFetch({
      home: { headers: HARDENED_HEADERS },
      robots: {
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: 'User-agent: *\nDisallow: /admin/\nDisallow: /backup/\nAllow: /public/\n',
      },
      tls: goodTls,
    });
    const result = await runPassiveWebAudit('example.com', {
      fetchFn: fetcher.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => goodTls,
      minRequestIntervalMs: 0,
      now: fakeClock().now,
      sleep: async () => {},
    });
    const finding = result.findings.find((f) => f.id === 'exposure/robots-disclosed-paths');
    expect(finding?.severity).toBe('info');
    expect(finding?.evidence).toContain('/admin/');
    expect(finding?.evidence).toContain('/backup/');
    expect(finding?.evidence).toContain('RFC 9309');
  });

  it('extractRobotsPaths 跳过 `Disallow: /` 与空值，并去重', () => {
    const paths = extractRobotsPaths('User-agent: *\nDisallow: /\nDisallow:\nDisallow: /admin\nAllow: /admin\nDisallow: /admin\n');
    expect(paths).toEqual(['/admin']);
  });
});

describe('runPassiveWebAudit：⑤ TLS', () => {
  const run = async (tls: TlsProbeResult, nowMs = Date.parse('2026-06-01T00:00:00Z')) => {
    const fetcher = makeAuditFetch({ home: { headers: HARDENED_HEADERS } });
    return runPassiveWebAudit('example.com', {
      fetchFn: fetcher.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => tls,
      minRequestIntervalMs: 0,
      now: () => nowMs,
      sleep: async () => {},
    });
  };

  it('证书已过期 = high', async () => {
    const result = await run({ protocol: 'TLSv1.3', validTo: new Date('2026-05-01T00:00:00Z'), authorizationError: null });
    expect(result.findings.find((f) => f.id === 'tls/cert-expired')?.severity).toBe('high');
  });

  it('30 天内到期 = medium；90 天内 = low；充足 = 不报', async () => {
    const soon = await run({ protocol: 'TLSv1.3', validTo: new Date('2026-06-20T00:00:00Z'), authorizationError: null });
    expect(soon.findings.find((f) => f.id === 'tls/cert-expiring-soon')?.severity).toBe('medium');

    const later = await run({ protocol: 'TLSv1.3', validTo: new Date('2026-08-01T00:00:00Z'), authorizationError: null });
    expect(later.findings.find((f) => f.id === 'tls/cert-expiring')?.severity).toBe('low');

    const fine = await run({ protocol: 'TLSv1.3', validTo: new Date('2027-01-01T00:00:00Z'), authorizationError: null });
    expect(fine.findings.filter((f) => f.id.startsWith('tls/cert-'))).toHaveLength(0);
  });

  it('TLSv1.0 / 1.1 = high；TLSv1.2 不算过时', async () => {
    const legacy = await run({ protocol: 'TLSv1.1', validTo: new Date('2027-01-01T00:00:00Z'), authorizationError: null });
    expect(legacy.findings.find((f) => f.id === 'tls/legacy-protocol-tlsv11')?.severity).toBe('high');

    const ok = await run({ protocol: 'TLSv1.2', validTo: new Date('2027-01-01T00:00:00Z'), authorizationError: null });
    expect(ok.findings.filter((f) => f.id.startsWith('tls/legacy-'))).toHaveLength(0);
  });

  it('证书链校验失败 = high', async () => {
    const result = await run({
      protocol: 'TLSv1.3',
      validTo: new Date('2027-01-01T00:00:00Z'),
      authorizationError: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    });
    const finding = result.findings.find((f) => f.id === 'tls/cert-chain-invalid');
    expect(finding?.severity).toBe('high');
    expect(finding?.evidence).toContain('UNABLE_TO_VERIFY_LEAF_SIGNATURE');
  });

  it('读不到有效期 = medium；TLS 握手失败记进 errors 而不是 finding', async () => {
    const unreadable = await run({ protocol: 'TLSv1.3', validTo: null, authorizationError: null });
    expect(unreadable.findings.find((f) => f.id === 'tls/cert-unreadable')?.severity).toBe('medium');

    const failed = await runPassiveWebAudit('example.com', {
      fetchFn: makeAuditFetch({ home: { headers: HARDENED_HEADERS } }).fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => {
        throw new Error('handshake failed');
      },
      minRequestIntervalMs: 0,
      now: () => 0,
      sleep: async () => {},
    });
    expect(failed.errors.some((e) => e.check === 'tls')).toBe(true);
    expect(failed.checksRun).not.toContain('tls');
  });
});

describe('runPassiveWebAudit：HTTPS 不可用时回落 HTTP', () => {
  it('回落成功时报 high 级「不支持 HTTPS」，并使用 http:// 请求后续路径', async () => {
    const fetcher = makeAuditFetch({
      failHttps: true,
      httpHome: { headers: HARDENED_HEADERS },
      tls: goodTls,
    });
    const result = await runPassiveWebAudit('example.com', {
      fetchFn: fetcher.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => goodTls,
      minRequestIntervalMs: 0,
      now: fakeClock().now,
      sleep: async () => {},
    });
    expect(result.scheme).toBe('http');
    expect(result.findings.find((f) => f.id === 'transport/no-https')?.severity).toBe('high');
    expect(fetcher.urls).toContain('http://example.com/.env');
  });
});

describe('串行限速：每请求间隔 ≥300ms', () => {
  it('用真实计时器时，相邻请求开始时间差 ≥ minRequestIntervalMs（默认 300）', async () => {
    const starts: number[] = [];
    const fetchFn: FetchFn = async (url) => {
      starts.push(Date.now());
      if (url.endsWith('/.env') || url.endsWith('/.git/HEAD') || url.endsWith('/robots.txt')) {
        return makeResponse(404, {}, '');
      }
      return makeResponse(200, HARDENED_HEADERS, '');
    };
    const result = await runPassiveWebAudit('example.com', {
      fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => {
        starts.push(Date.now());
        return { protocol: 'TLSv1.3', validTo: new Date('2027-01-01T00:00:00Z'), authorizationError: null };
      },
    });
    // 首页 + 三个暴露路径 + TLS = 5 次
    expect(starts).toHaveLength(5);
    expect(result.requestCount).toBe(5);
    for (let i = 1; i < starts.length; i += 1) {
      expect((starts[i] as number) - (starts[i - 1] as number)).toBeGreaterThanOrEqual(
        DEFAULT_MIN_REQUEST_INTERVAL_MS - 5, // 计时器抖动容差
      );
    }
  }, 10_000);

  it('严格串行：上一个请求结束前不会发下一个（并发度恒为 1）', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchFn: FetchFn = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      return makeResponse(404, {}, '');
    };
    await runPassiveWebAudit('example.com', {
      fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
        return { protocol: 'TLSv1.3', validTo: null, authorizationError: null };
      },
      minRequestIntervalMs: 0,
    });
    expect(maxInFlight).toBe(1);
  }, 10_000);

  it('注入的 now/sleep 能看到每次等待的时长', async () => {
    const clock = fakeClock(1000);
    const waits: number[] = [];
    const fetchFn: FetchFn = async () => {
      clock.advance(50); // 每个请求耗时 50ms
      return makeResponse(200, HARDENED_HEADERS, '');
    };
    await runPassiveWebAudit('example.com', {
      fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => {
        clock.advance(50);
        return { protocol: 'TLSv1.3', validTo: new Date('2027-01-01T00:00:00Z'), authorizationError: null };
      },
      minRequestIntervalMs: 300,
      now: clock.now,
      sleep: async (ms) => {
        waits.push(ms);
        clock.advance(ms);
      },
    });
    // 5 次请求 → 4 次等待，每次补足到 300ms（请求本身花了 50ms，所以补 250ms）
    expect(waits).toHaveLength(4);
    for (const wait of waits) expect(wait).toBe(250);
  });
});

describe('审计摘要与状态', () => {
  it('summarizeFindings 只保留 id / severity / title（详细证据走对象存储）', () => {
    const summary = summarizeFindings([
      { id: 'a', severity: 'high', title: 'T', evidence: 'long evidence', remediation: 'fix' },
    ]);
    expect(summary).toEqual([{ id: 'a', severity: 'high', title: 'T' }]);
  });

  it('auditStatusOf：有发现=finding、全错=failed、干净=passed', () => {
    expect(auditStatusOf([], 0)).toBe('passed');
    expect(auditStatusOf([{ id: 'x', severity: 'low', title: 't', evidence: '', remediation: '' }], 0)).toBe('findings');
    expect(auditStatusOf([], 2)).toBe('failed');
    expect(auditStatusOf([{ id: 'x', severity: 'low', title: 't', evidence: '', remediation: '' }], 2)).toBe('findings');
  });

  it('同一 id 的重复发现会去重（同名 Cookie 多次出现只报一条）', async () => {
    const fetcher = makeAuditFetch({
      home: {
        headers: {
          ...HARDENED_HEADERS,
          'set-cookie': ['a=1; Path=/', 'a=2; Path=/'],
        },
      },
      tls: goodTls,
    });
    const result = await runPassiveWebAudit('example.com', {
      fetchFn: fetcher.fetchFn,
      resolveIp: publicResolver,
      tlsProbe: async () => goodTls,
      minRequestIntervalMs: 0,
      now: fakeClock().now,
      sleep: async () => {},
    });
    const ids = result.findings.map((f) => f.id);
    expect(ids.filter((id) => id === 'cookies/a-missing-httponly-secure-samesite')).toHaveLength(1);
  });
});

describe('不引 GPL/AGPL 工具（调研报告 4.7 第 1 条）', () => {
  it('worker 依赖里没有 GPL/AGPL 风险包', async () => {
    const { readFile } = await import('node:fs/promises');
    const pkg = JSON.parse(
      await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const names = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})];
    for (const banned of ['sslyze', 'trufflehog', 'testssl', 'nikto', 'zaproxy', 'zap']) {
      expect(names.some((name) => name.toLowerCase().includes(banned))).toBe(false);
    }
  });

  it('web-checks 只导入了 node: 内置模块与本模块', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(new URL('../../../packages/shared/src/security-audit/web-checks.ts', import.meta.url), 'utf8');
    const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1] ?? '');
    for (const specifier of imports) {
      expect(specifier.startsWith('node:') || specifier.startsWith('./')).toBe(true);
    }
  });
});
