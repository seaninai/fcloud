import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { LIMITS, REDIS_KEYS } from '@fcloud/shared';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { registerAuthRoutes } from './auth.js';
import { loadLocalEnvironment, parseMysqlConfig } from './config.js';
import { createMysqlPool } from './mysql.js';
import { closeRedis, getRedis } from './redis.js';
import { withTimeout } from './timeout.js';
import { hashPassword, verifyPassword } from './users.js';

const testId = randomBytes(8).toString('hex');
const rootIp = `fd31:${testId.slice(0, 4)}:${testId.slice(4, 8)}:${testId.slice(8, 12)}:${testId.slice(12)}`;
const password = '  sample-integration-password  ';
const startMinute = Math.floor(Date.now() / 60_000);
const emails = new Set<string>();
const codes = new Set<string>();
const sessionKeys = new Set<string>();
const rateIps = new Set<string>();
const apps: FastifyInstance[] = [];
const logs: string[] = [];
const logStream = new Writable({
  write(chunk, _encoding, done) {
    logs.push(String(chunk));
    done();
  },
});

let mysql: Pool;
let redis: Redis;
let app: FastifyInstance;

function fixtureEmail(): string {
  const email = `auth-int-${testId}-${emails.size}@example.invalid`;
  emails.add(email);
  return email;
}

function fixtureIp(): string {
  const ip = `${rootIp}::${(rateIps.size + 1).toString(16)}`;
  rateIps.add(ip);
  return ip;
}

function testApp(cookieSecure: boolean, trustProxy: string[] = [], database = mysql): FastifyInstance {
  const result = buildApp({
    mysql: () => database.query('SELECT 1'),
    redis: () => redis.ping(),
    rabbitmq: async () => {},
  }, { stream: logStream }, trustProxy);
  registerAuthRoutes(result, { mysql: database, redis, cookieSecure });
  apps.push(result);
  return result;
}

async function seedInvite(expired = false): Promise<string> {
  const code = randomBytes(10).toString('hex').toUpperCase();
  codes.add(code);
  await mysql.execute('INSERT INTO invite_codes (code, expires_at) VALUES (?, ?)', [code, expired ? new Date(0) : null]);
  return code;
}

async function seedUser(role: 'user' | 'admin'): Promise<string> {
  const email = fixtureEmail();
  await mysql.execute('INSERT INTO users (email, password_hash, role) VALUES (?, ?, ?)', [email, await hashPassword(password), role]);
  return email;
}

function register(inviteCode: string, email: string, candidate = password) {
  return app.inject({ method: 'POST', url: '/api/auth/register', payload: { inviteCode, email, password: candidate } });
}

function login(email: string, candidate = password, ip = fixtureIp(), forwardedFor?: string, instance = app) {
  return instance.inject({
    method: 'POST',
    url: '/api/auth/login',
    remoteAddress: ip,
    headers: forwardedFor ? { 'x-forwarded-for': forwardedFor } : undefined,
    payload: { email, password: candidate },
  });
}

function sessionCookie(headers: { 'set-cookie'?: string | string[] }): { cookie: string; key: string; header: string } {
  const header = Array.isArray(headers['set-cookie']) ? headers['set-cookie'][0] : headers['set-cookie'];
  const token = header?.match(/^fc_sess=([\w-]{43});/)?.[1];
  if (!header || !token) throw new Error('Expected a valid session cookie.');
  expect(Buffer.from(token, 'base64url')).toHaveLength(32);
  const key = REDIS_KEYS.authSession(token);
  sessionKeys.add(key);
  return { cookie: `fc_sess=${token}`, key, header };
}

async function usedCount(code: string): Promise<number> {
  const [rows] = await mysql.execute<(RowDataPacket & { used_count: number })[]>('SELECT used_count FROM invite_codes WHERE code = ?', [code]);
  return rows[0]!.used_count;
}

beforeAll(async () => {
  loadLocalEnvironment();
  const { mysqlUrl } = parseMysqlConfig(process.env);
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) throw new Error('REDIS_URL is required for integration tests.');
  mysql = createMysqlPool(mysqlUrl);
  redis = getRedis(redisUrl);
  if (redis.status !== 'ready') {
    await withTimeout(new Promise<void>((resolve) => redis.once('ready', resolve)), 5000);
  }
  await mysql.query('SELECT 1');
  app = testApp(true);
});

afterAll(async () => {
  try {
    await Promise.all(apps.map((instance) => instance.close()));
    for (const email of emails) await mysql.execute('DELETE FROM users WHERE email = ?', [email]);
    for (const code of codes) await mysql.execute('DELETE FROM invite_codes WHERE code = ?', [code]);
    const lastMinute = Math.floor(Date.now() / 60_000) + 1;
    for (let minute = startMinute; minute <= lastMinute; minute++) {
      for (const ip of rateIps) sessionKeys.add(`rl:login:${ip}:${minute}`);
    }
    if (sessionKeys.size) await redis.del([...sessionKeys]);
  } finally {
    await Promise.allSettled([mysql?.end(), closeRedis()]);
  }
});

describe('registration and authentication with MySQL and Redis', () => {
  it('registers, logs in, returns the account, and revokes the cookie on logout', async () => {
    const email = fixtureEmail();
    const code = await seedInvite();
    const created = await register(code, ` ${email.toUpperCase()} `);
    expect(created.statusCode).toBe(201);
    const { user } = created.json();
    expect(user).toEqual({ id: expect.any(Number), email, role: 'user', createdAt: expect.any(String) });
    const original = sessionCookie(created.headers);
    expect(original.header).toMatch(/; HttpOnly/i);
    expect(original.header).toMatch(/; SameSite=Lax/i);
    expect(original.header).toMatch(/; Secure/i);
    expect(original.header).toMatch(/; Path=\//i);
    expect(original.header).toContain(`Max-Age=${LIMITS.sessionTtlSeconds}`);
    expect(JSON.parse((await redis.get(original.key))!)).toEqual({ userId: user.id, role: 'user' });
    const ttl = await redis.ttl(original.key);
    expect(ttl).toBeGreaterThanOrEqual(LIMITS.sessionTtlSeconds - 5);
    expect(ttl).toBeLessThanOrEqual(LIMITS.sessionTtlSeconds);

    const [rows] = await mysql.execute<(RowDataPacket & { password_hash: string })[]>('SELECT password_hash FROM users WHERE email = ?', [email]);
    const hash = rows[0]!.password_hash;
    expect(hash).toMatch(/^\$argon2id\$/);
    expect(hash).not.toContain(password.trim());
    expect(await verifyPassword(hash, password)).toBe(true);

    const wrong = await login(email, password.trim());
    const missing = await login(fixtureEmail());
    expect(wrong.statusCode).toBe(401);
    expect(missing.statusCode).toBe(401);
    expect(wrong.json()).toEqual({ error: { code: 'INVALID_CREDENTIALS', message: '邮箱或密码错误' } });
    expect(missing.json()).toEqual(wrong.json());

    const signedIn = await login(` ${email.toUpperCase()} `);
    expect(signedIn.statusCode).toBe(200);
    expect(signedIn.json()).toEqual({ user });
    const session = sessionCookie(signedIn.headers);
    expect(session.key).not.toBe(original.key);
    const me = await app.inject({ url: '/api/me', headers: { cookie: session.cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual({ user });
    const logout = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: session.cookie } });
    expect(logout.statusCode).toBe(204);
    expect(logout.body).toBe('');
    expect(logout.headers['set-cookie']).toMatch(/^fc_sess=;/);
    expect(await redis.get(session.key)).toBeNull();
    expect((await app.inject({ url: '/api/me', headers: { cookie: session.cookie } })).statusCode).toBe(401);
    for (const secret of [password.trim(), hash, session.cookie, original.cookie]) {
      expect(logs.join('')).not.toContain(secret);
    }
  });

  it('claims a single-use invitation atomically and rejects exhausted and expired invitations', async () => {
    const code = await seedInvite();
    const results = await Promise.all([register(code, fixtureEmail()), register(code, fixtureEmail())]);
    expect(results.map((result) => result.statusCode).sort()).toEqual([201, 400]);
    for (const result of results) if (result.statusCode === 201) sessionCookie(result.headers);
    expect(await usedCount(code)).toBe(1);
    expect((await register(code, fixtureEmail())).statusCode).toBe(400);
    expect((await register(await seedInvite(true), fixtureEmail())).statusCode).toBe(400);
  });

  it('preserves the invitation when a duplicate account or Redis failure prevents registration', async () => {
    const code = await seedInvite();
    const existing = await seedUser('user');
    const duplicate = await register(code, existing);
    expect(duplicate.statusCode).toBe(409);
    expect(await usedCount(code)).toBe(0);

    const email = fixtureEmail();
    const redisFailure = vi.spyOn(redis, 'set').mockRejectedValueOnce(new Error(`private failure ${password}`));
    try {
      const failed = await register(code, email);
      expect(failed.statusCode).toBe(500);
      expect(failed.headers['set-cookie']).toBeUndefined();
      expect(failed.body).not.toContain(password.trim());
      expect(logs.join('')).not.toContain(password.trim());
    } finally {
      redisFailure.mockRestore();
    }
    expect(await usedCount(code)).toBe(0);
    const [rows] = await mysql.execute<RowDataPacket[]>('SELECT id FROM users WHERE email = ?', [email]);
    expect(rows).toEqual([]);
    const retry = await register(code, email);
    expect(retry.statusCode).toBe(201);
    sessionCookie(retry.headers);
  });

  it('requires admins and creates or lists the shared invite DTO', async () => {
    const url = '/api/admin/invites';
    const ordinary = sessionCookie((await login(await seedUser('user'))).headers);
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url, headers: { cookie: ordinary.cookie } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url, headers: { cookie: ordinary.cookie } })).statusCode).toBe(403);

    const admin = sessionCookie((await login(await seedUser('admin'))).headers);
    const headers = { cookie: admin.cookie };
    const creation = await app.inject({ method: 'POST', url, headers });
    expect(creation.statusCode).toBe(201);
    const { invite } = creation.json();
    codes.add(invite.code);
    expect(invite).toEqual({
      id: expect.any(Number),
      code: expect.stringMatching(/^[2-9A-HJ-NP-Z]{12}$/),
      createdAt: expect.any(String),
      maxUses: 1,
      usedCount: 0,
      expiresAt: null,
    });

    const dated = await app.inject({ method: 'POST', url, headers, payload: { maxUses: 2, expiresInDays: 4000 } });
    expect(dated.statusCode).toBe(201);
    const datedInvite = dated.json().invite;
    codes.add(datedInvite.code);
    expect(datedInvite.maxUses).toBe(2);
    expect(Date.parse(datedInvite.expiresAt)).toBeGreaterThan(Date.now());
    const list = await app.inject({ url, headers });
    expect(list.statusCode).toBe(200);
    expect(list.json().invites).toEqual(expect.arrayContaining([invite, datedInvite]));
    for (const payload of [{ maxUses: 0 }, { maxUses: '2' }, { expiresInDays: 1.5 }, { expiresInDays: 5_000_000 }]) {
      expect((await app.inject({ method: 'POST', url, headers, payload })).statusCode).toBe(400);
    }
  });

  it('uses UTC for invite expiry and account timestamps in a non-UTC MySQL session', async () => {
    const database = createMysqlPool(parseMysqlConfig(process.env).mysqlUrl);
    try {
      await database.query("SET time_zone = '+09:00'");
      const [reference] = await database.query<(RowDataPacket & { utc: Date; zone: string })[]>(
        'SELECT UTC_TIMESTAMP(3) AS utc, @@session.time_zone AS zone',
      );
      const { utc, zone } = reference[0]!;
      expect(zone).toBe('+09:00');

      const zonedApp = testApp(true, [], database);
      const adminLogin = await login(await seedUser('admin'), password, fixtureIp(), undefined, zonedApp);
      const admin = sessionCookie(adminLogin.headers);
      const inviteResponse = await zonedApp.inject({
        method: 'POST', url: '/api/admin/invites', headers: { cookie: admin.cookie },
      });
      expect(inviteResponse.statusCode).toBe(201);
      const { invite } = inviteResponse.json();
      codes.add(invite.code);
      expect(Math.abs(Date.parse(invite.createdAt) - utc.getTime())).toBeLessThan(5000);
      await database.execute('UPDATE invite_codes SET expires_at = ? WHERE id = ?', [new Date(utc.getTime() + 3_600_000), invite.id]);

      const email = fixtureEmail();
      const created = await zonedApp.inject({
        method: 'POST', url: '/api/auth/register', payload: { inviteCode: invite.code, email, password },
      });
      expect(created.statusCode).toBe(201);
      sessionCookie(created.headers);
      expect(Math.abs(Date.parse(created.json().user.createdAt) - utc.getTime())).toBeLessThan(5000);
      const signedIn = await login(email, password, fixtureIp(), undefined, zonedApp);
      expect(signedIn.statusCode).toBe(200);
      sessionCookie(signedIn.headers);
      const [rows] = await database.execute<(RowDataPacket & { last_login_at: Date })[]>(
        'SELECT last_login_at FROM users WHERE email = ?', [email],
      );
      expect(Math.abs(rows[0]!.last_login_at.getTime() - utc.getTime())).toBeLessThan(5000);
    } finally {
      await database.end();
    }
  });

  it('counts ten login attempts per fixed minute and trusts only a configured proxy', async () => {
    const minute = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(minute);
    const directIp = fixtureIp();
    const attacker = fixtureEmail();
    try {
      for (let attempt = 0; attempt < 10; attempt++) {
        const denied = await login(attacker, password, directIp, fixtureIp());
        expect(denied.statusCode).toBe(401);
      }
      const limited = await login(attacker, password, directIp, fixtureIp());
      expect(limited.statusCode).toBe(429);
      expect(limited.json().error.code).toBe('RATE_LIMITED');
      expect(await redis.ttl(`rl:login:${directIp}:${Math.floor(minute / 60_000)}`)).toBeGreaterThan(0);
      clock.mockReturnValue(minute + 60_000);
      expect((await login(attacker, password, directIp)).statusCode).toBe(401);

      const trustedIp = fixtureIp();
      const proxied = testApp(false, [trustedIp]);
      const forwardedIp = fixtureIp();
      const email = await seedUser('user');
      const signedIn = await login(email, password, trustedIp, forwardedIp, proxied);
      expect(signedIn.statusCode).toBe(200);
      expect(sessionCookie(signedIn.headers).header).not.toMatch(/; Secure/i);
      const nextMinute = Math.floor((minute + 60_000) / 60_000);
      expect(await redis.get(`rl:login:${forwardedIp}:${nextMinute}`)).toBe('1');
      expect(await redis.get(`rl:login:${trustedIp}:${nextMinute}`)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });
});
