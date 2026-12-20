// 3.29.0：域名强授权 + 非破坏性 Web 安全体检 HTTP 路由（#125 接线）。
//
// 端点（全部 requireUser，严格按 user_id 隔离）：
//   GET    /api/security-audit/domains             当前用户的域名授权列表 + 最近 20 条体检日志
//   POST   /api/security-audit/domains             登记待验证域名并生成 fcloud-verify=<32hex> 令牌
//   POST   /api/security-audit/domains/:id/verify  平台侧真实校验 DNS TXT / .well-known 所有权（通过后 7 天有效）
//   DELETE /api/security-audit/domains/:id         删除当前用户的某条域名授权记录
//   POST   /api/security-audit/run                 重查有效授权 → 未授权写 blocked 留痕并 403；有效则跑被动体检并落库
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import {
  DomainVerifyError,
  PassiveAuditRefusedError,
  VERIFY_TXT_PREFIX,
  WELL_KNOWN_PATH,
  auditStatusOf,
  authorizationExpiry,
  createVerificationToken,
  isAuthorizationActive,
  normalizeTargetDomain,
  runPassiveWebAudit,
  verifyDomainOwnership,
  type DomainOwnershipResult,
  type DomainVerifyMethod,
  type PassiveAuditOptions,
  type PassiveAuditResult,
  type SecurityFinding,
  type VerifyOwnershipInput,
} from '@fcloud/shared/security-audit';
import { authenticatedUser, createAuthHooks } from './auth.js';
import { HttpError } from './http-error.js';

export interface SecurityAuditRoutesOptions {
  mysql: Pool;
  redis: Redis;
  /** 测试可注入假校验器 / 假扫描器，避免打真实公网。 */
  verifyOwnership?: (input: VerifyOwnershipInput) => Promise<DomainOwnershipResult>;
  runAudit?: (domain: string, opts?: PassiveAuditOptions) => Promise<PassiveAuditResult>;
  now?: () => Date;
  /** 仅单测注入，跳过 cookie 插件直接返回当前 userId。 */
  testUserId?: () => number;
}

interface DomainVerificationRow extends RowDataPacket {
  id: number;
  user_id: number;
  domain: string;
  method: DomainVerifyMethod;
  token: string;
  verified_at: Date | string | null;
  expires_at: Date | string | null;
  created_at: Date | string;
}

interface AuditLogRow extends RowDataPacket {
  id: number;
  user_id: number;
  domain: string;
  task_id: string | null;
  checks_json: unknown;
  status: 'passed' | 'findings' | 'failed' | 'blocked';
  created_at: Date | string;
}

const toIso = (v: Date | string | null | undefined): string | null => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const toDate = (v: Date | string | null | undefined): Date | null => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

function serializeDomain(row: DomainVerificationRow, now: Date) {
  const verifiedAt = toDate(row.verified_at);
  const expiresAt = toDate(row.expires_at);
  return {
    id: Number(row.id),
    domain: row.domain,
    method: row.method,
    token: row.token,
    txtHost: `${VERIFY_TXT_PREFIX}.${row.domain}`,
    wellKnownUrl: `https://${row.domain}${WELL_KNOWN_PATH}`,
    verifiedAt: toIso(verifiedAt),
    expiresAt: toIso(expiresAt),
    active: isAuthorizationActive({ verifiedAt, expiresAt }, now),
    createdAt: toIso(row.created_at) ?? now.toISOString(),
  };
}

function parseChecksJson(raw: unknown): SecurityFinding[] {
  if (Array.isArray(raw)) return raw as SecurityFinding[];
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as SecurityFinding[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function serializeLog(row: AuditLogRow) {
  return {
    id: Number(row.id),
    domain: row.domain,
    taskId: row.task_id ?? null,
    status: row.status,
    findings: parseChecksJson(row.checks_json),
    createdAt: toIso(row.created_at) ?? new Date().toISOString(),
  };
}

function parseCreateBody(body: unknown): { domain: string; method: DomainVerifyMethod } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'BAD_REQUEST', '请输入有效的请求参数');
  }
  const { domain, method } = body as Record<string, unknown>;
  const m: DomainVerifyMethod = method === 'well_known' ? 'well_known' : method === 'dns_txt' || method === undefined ? 'dns_txt' : (() => {
    throw new HttpError(400, 'BAD_REQUEST', '验证方式只支持 dns_txt 或 well_known');
  })();
  try {
    return { domain: normalizeTargetDomain(domain), method: m };
  } catch (e) {
    if (e instanceof DomainVerifyError) {
      throw new HttpError(400, 'INVALID_DOMAIN', e.message);
    }
    throw e;
  }
}

export function registerSecurityAuditRoutes(app: FastifyInstance, options: SecurityAuditRoutesOptions): void {
  const { mysql } = options;
  const verifyFn = options.verifyOwnership ?? verifyDomainOwnership;
  const auditFn = options.runAudit ?? runPassiveWebAudit;
  const nowFn = options.now ?? (() => new Date());
  const { requireUser } = createAuthHooks(options);
  const auth = options.testUserId ? {} : { preHandler: requireUser };
  const userIdOf = (request: Parameters<typeof authenticatedUser>[0]): number =>
    options.testUserId ? options.testUserId() : authenticatedUser(request).id;

  app.get('/api/security-audit/domains', auth, async (request) => {
    const userId = userIdOf(request);
    const now = nowFn();
    const [[domainRows], [logRows]] = await Promise.all([
      mysql.query<DomainVerificationRow[]>(
        `SELECT id, user_id, domain, method, token, verified_at, expires_at, created_at
         FROM domain_verifications
         WHERE user_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 50`,
        [userId],
      ),
      mysql.query<AuditLogRow[]>(
        `SELECT id, user_id, domain, task_id, checks_json, status, created_at
         FROM security_audit_logs
         WHERE user_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 20`,
        [userId],
      ),
    ]);
    return {
      domains: domainRows.map((r) => serializeDomain(r, now)),
      logs: logRows.map(serializeLog),
    };
  });

  app.post('/api/security-audit/domains', auth, async (request, reply) => {
    const userId = userIdOf(request);
    const { domain, method } = parseCreateBody(request.body);
    const token = createVerificationToken();
    const now = nowFn();
    const [res] = await mysql.query<ResultSetHeader>(
      `INSERT INTO domain_verifications (user_id, domain, method, token)
       VALUES (?, ?, ?, ?)`,
      [userId, domain, method, token],
    );
    return reply.code(201).send({
      domain: {
        id: Number(res.insertId),
        domain,
        method,
        token,
        txtHost: `${VERIFY_TXT_PREFIX}.${domain}`,
        wellKnownUrl: `https://${domain}${WELL_KNOWN_PATH}`,
        verifiedAt: null,
        expiresAt: null,
        active: false,
        createdAt: now.toISOString(),
      },
    });
  });

  app.post<{ Params: { id: string } }>('/api/security-audit/domains/:id/verify', auth, async (request) => {
    const userId = userIdOf(request);
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id < 1) throw new HttpError(400, 'BAD_REQUEST', '记录 id 无效');

    const [rows] = await mysql.query<DomainVerificationRow[]>(
      `SELECT id, user_id, domain, method, token, verified_at, expires_at, created_at
       FROM domain_verifications
       WHERE id = ? AND user_id = ?
       LIMIT 1`,
      [id, userId],
    );
    const row = rows[0];
    if (!row) throw new HttpError(404, 'NOT_FOUND', '域名记录不存在');

    const result = await verifyFn({
      domain: row.domain,
      method: row.method,
      token: row.token,
    });
    if (!result.verified) {
      return {
        verified: false,
        reason: result.reason ?? 'unknown',
        detail: result.detail ?? '未能验证域名所有权，请检查配置是否生效',
      };
    }

    const verifiedAt = nowFn();
    const expiresAt = authorizationExpiry(verifiedAt);
    await mysql.query(
      `UPDATE domain_verifications SET verified_at = ?, expires_at = ? WHERE id = ? AND user_id = ?`,
      [verifiedAt, expiresAt, id, userId],
    );
    return {
      verified: true,
      domain: serializeDomain({ ...row, verified_at: verifiedAt, expires_at: expiresAt }, verifiedAt),
    };
  });

  app.delete<{ Params: { id: string } }>('/api/security-audit/domains/:id', auth, async (request, reply) => {
    const userId = userIdOf(request);
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id < 1) throw new HttpError(400, 'BAD_REQUEST', '记录 id 无效');
    const [res] = await mysql.query<ResultSetHeader>(
      `DELETE FROM domain_verifications WHERE id = ? AND user_id = ?`,
      [id, userId],
    );
    if (res.affectedRows === 0) throw new HttpError(404, 'NOT_FOUND', '域名记录不存在');
    return reply.code(204).send();
  });

  app.post('/api/security-audit/run', auth, async (request) => {
    const userId = userIdOf(request);
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) {
      throw new HttpError(400, 'BAD_REQUEST', '请输入要体检的域名');
    }
    let domain: string;
    try {
      domain = normalizeTargetDomain((request.body as Record<string, unknown>).domain);
    } catch (e) {
      if (e instanceof DomainVerifyError) throw new HttpError(400, 'INVALID_DOMAIN', e.message);
      throw e;
    }

    const now = nowFn();
    const [verifs] = await mysql.query<DomainVerificationRow[]>(
      `SELECT id, user_id, domain, method, token, verified_at, expires_at, created_at
       FROM domain_verifications
       WHERE user_id = ? AND domain = ? AND verified_at IS NOT NULL
       ORDER BY expires_at DESC, id DESC
       LIMIT 1`,
      [userId, domain],
    );
    const active = verifs[0]
      ? isAuthorizationActive(
          { verifiedAt: toDate(verifs[0].verified_at), expiresAt: toDate(verifs[0].expires_at) },
          now,
        )
      : false;

    if (!active) {
      // 未授权或已过期：落库 blocked 审计留痕，绝不发出任何探测请求
      await mysql.query(
        `INSERT INTO security_audit_logs (user_id, domain, task_id, checks_json, status)
         VALUES (?, ?, NULL, NULL, 'blocked')`,
        [userId, domain],
      );
      throw new HttpError(403, 'AUTHORIZATION_REQUIRED', '该域名尚未完成所有权验证或授权已过期（7 天有效期），禁止扫描');
    }

    let audit: PassiveAuditResult;
    const startedAt = Date.now();
    try {
      audit = await auditFn(domain);
    } catch (e) {
      if (e instanceof DomainVerifyError || e instanceof PassiveAuditRefusedError) {
        await mysql.query(
          `INSERT INTO security_audit_logs (user_id, domain, task_id, checks_json, status)
           VALUES (?, ?, NULL, NULL, 'blocked')`,
          [userId, domain],
        );
        throw new HttpError(403, 'AUDIT_REFUSED', e.message);
      }
      await mysql.query(
        `INSERT INTO security_audit_logs (user_id, domain, task_id, checks_json, status)
         VALUES (?, ?, NULL, NULL, 'failed')`,
        [userId, domain],
      );
      throw new HttpError(502, 'AUDIT_FAILED', `安全体检执行失败：${(e as Error).message}`);
    }

    const status = auditStatusOf(audit.findings, audit.errors.length);
    const [insertRes] = await mysql.query<ResultSetHeader>(
      `INSERT INTO security_audit_logs (user_id, domain, task_id, checks_json, status)
       VALUES (?, ?, NULL, ?, ?)`,
      [userId, domain, JSON.stringify(audit.findings), status],
    );

    return {
      logId: Number(insertRes.insertId),
      domain: audit.domain,
      status,
      findings: audit.findings,
      errors: audit.errors,
      requestCount: audit.requestCount,
      durationMs: Date.now() - startedAt,
      createdAt: now.toISOString(),
    };
  });
}
