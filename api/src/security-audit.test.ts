import { describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { registerSecurityAuditRoutes } from './security-audit.js';
import type { Pool } from 'mysql2/promise';
import type { Redis } from 'ioredis';

const SESSION_COOKIE = 'fcloud_session=tok123';

function makeRedis(): Redis {
  return {
    get: vi.fn(async (key: string) =>
      key === 'auth:sess:tok123'
        ? JSON.stringify({ userId: 7, email: 'owner@example.com', role: 'user' })
        : null,
    ),
  } as unknown as Redis;
}

describe('security-audit API routes', () => {
  it('POST /api/security-audit/domains 拒绝私网/IP，接受公网域名并返回 token', async () => {
    const query = vi.fn(async () => [{ insertId: 42 }]);
    const app = buildApp({ mysql: async () => 1, redis: async () => 'PONG', rabbitmq: async () => true });
    registerSecurityAuditRoutes(app, { mysql: { query } as unknown as Pool, redis: makeRedis(), testUserId: () => 7 });

    const bad = await app.inject({
      method: 'POST',
      url: '/api/security-audit/domains',
      headers: { cookie: SESSION_COOKIE },
      payload: { domain: '127.0.0.1', method: 'dns_txt' },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('INVALID_DOMAIN');

    const ok = await app.inject({
      method: 'POST',
      url: '/api/security-audit/domains',
      headers: { cookie: SESSION_COOKIE },
      payload: { domain: 'Example.COM', method: 'dns_txt' },
    });
    expect(ok.statusCode).toBe(201);
    const body = ok.json().domain;
    expect(body.id).toBe(42);
    expect(body.domain).toBe('example.com');
    expect(body.token).toMatch(/^fcloud-verify=[0-9a-f]{32}$/);
    expect(body.txtHost).toBe('_fcloud-verify.example.com');
    expect(body.active).toBe(false);
  });

  it('POST /api/security-audit/run 未授权时拒绝 403 且写 blocked 审计日志，不调用扫描器', async () => {
    const queries: string[] = [];
    const query = vi.fn(async (sql: string) => {
      queries.push(sql);
      if (sql.includes('FROM domain_verifications')) return [[]];
      return [{ insertId: 1 }];
    });
    const runAudit = vi.fn();
    const app = buildApp({ mysql: async () => 1, redis: async () => 'PONG', rabbitmq: async () => true });
    registerSecurityAuditRoutes(app, {
      mysql: { query } as unknown as Pool,
      redis: makeRedis(),
      runAudit,
      testUserId: () => 7,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/security-audit/run',
      headers: { cookie: SESSION_COOKIE },
      payload: { domain: 'example.com' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('AUTHORIZATION_REQUIRED');
    expect(runAudit).not.toHaveBeenCalled();
    expect(queries.some((q) => q.includes('INSERT INTO security_audit_logs') && q.includes("'blocked'"))).toBe(true);
  });

  it('POST /api/security-audit/run 授权有效时执行被动体检并落库返回报告', async () => {
    const now = new Date('2026-12-20T05:00:00.000Z');
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM domain_verifications')) {
        return [[{
          id: 9,
          user_id: 7,
          domain: 'example.com',
          method: 'dns_txt',
          token: 'fcloud-verify=' + 'a'.repeat(32),
          verified_at: new Date('2026-12-19T05:00:00.000Z'),
          expires_at: new Date('2026-12-26T05:00:00.000Z'),
          created_at: new Date('2026-12-19T05:00:00.000Z'),
        }]];
      }
      return [{ insertId: 88 }];
    });
    const runAudit = vi.fn(async () => ({
      domain: 'example.com',
      scheme: 'https' as const,
      findings: [{ id: 'headers/missing-hsts', severity: 'medium' as const, title: '缺少 HSTS', evidence: 'no header', remediation: 'add HSTS' }],
      checksRun: ['headers', 'cookies', 'cors', 'exposure', 'tls'] as Array<'headers' | 'cookies' | 'cors' | 'exposure' | 'tls'>,
      errors: [],
      requestCount: 5,
    }));
    const app = buildApp({ mysql: async () => 1, redis: async () => 'PONG', rabbitmq: async () => true });
    registerSecurityAuditRoutes(app, {
      mysql: { query } as unknown as Pool,
      redis: makeRedis(),
      runAudit,
      now: () => now,
      testUserId: () => 7,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/security-audit/run',
      headers: { cookie: SESSION_COOKIE },
      payload: { domain: 'example.com' },
    });
    expect(res.statusCode).toBe(200);
    expect(runAudit).toHaveBeenCalledWith('example.com');
    const data = res.json();
    expect(data.logId).toBe(88);
    expect(data.status).toBe('findings');
    expect(data.findings).toHaveLength(1);
    expect(data.findings[0].id).toBe('headers/missing-hsts');
  });
});
