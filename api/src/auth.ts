import { randomBytes } from 'node:crypto';
import cookie from '@fastify/cookie';
import { LIMITS, REDIS_KEYS } from '@fcloud/shared';
import type { User, UserRole } from '@fcloud/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { HttpError } from './http-error.js';
import { registerInviteRoutes } from './invites.js';
import { isDuplicateKeyError } from './mysql.js';
import { hashPassword, normalizeEmail, readUser, safeId, toUser, verifyPassword } from './users.js';
import type { UserRow } from './users.js';

declare module 'fastify' {
  interface FastifyRequest {
    authUser: User | null;
  }
}

interface AuthOptions {
  mysql: Pool;
  redis: Redis;
  cookieSecure: boolean;
}

interface Session {
  userId: number;
  role: UserRole;
}

interface LoginRow extends UserRow {
  password_hash: string;
}

const sessionCookie = 'fc_sess';
const loginWindowMs = 60_000;
// A public dummy hash with the same Argon2id parameters as real accounts.
const dummyPasswordHash = '$argon2id$v=19$m=19456,t=2,p=1$Zih7uDRpGIua2Q6lQG3whw$TRzXOIi7Db7Fd+eBZaVF7vXekhwdpqlazFpnvF9rI1o';
const countLogin = `
  local count = redis.call('INCR', KEYS[1])
  if count == 1 then redis.call('EXPIRE', KEYS[1], 120) end
  return count
`;
const usableInvite = `
  code = ? AND used_count < max_uses
  AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP(3))
`;

function unauthenticated(): HttpError {
  return new HttpError(401, 'UNAUTHENTICATED', '请先登录');
}

export function authenticatedUser(request: FastifyRequest): User {
  if (!request.authUser) throw unauthenticated();
  return request.authUser;
}

function sessionToken(request: FastifyRequest): string | undefined {
  const token = request.cookies[sessionCookie];
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
}

function parseSession(value: string | null): Session | undefined {
  if (!value) return;
  try {
    const data = JSON.parse(value) as Partial<Session> | null;
    if (typeof data?.userId === 'number' && Number.isSafeInteger(data.userId) && data.userId > 0 &&
      (data.role === 'user' || data.role === 'admin')) {
      return { userId: data.userId, role: data.role };
    }
  } catch {
    // An invalid session is equivalent to an expired one.
  }
}

export function createAuthHooks({ mysql, redis }: Pick<AuthOptions, 'mysql' | 'redis'>) {
  async function requireUser(request: FastifyRequest): Promise<void> {
    const token = sessionToken(request);
    if (!token) throw unauthenticated();
    const session = parseSession(await redis.get(REDIS_KEYS.authSession(token)));
    if (!session) throw unauthenticated();
    const user = await readUser(mysql, session.userId);
    // A prior session must not gain privileges if the account is later promoted.
    if (!user || user.role !== session.role) throw unauthenticated();
    request.authUser = user;
  }

  async function requireAdmin(request: FastifyRequest): Promise<void> {
    await requireUser(request);
    if (authenticatedUser(request).role !== 'admin') {
      throw new HttpError(403, 'FORBIDDEN', '需要管理员权限');
    }
  }

  return { requireUser, requireAdmin };
}

function parseCredentials(body: unknown): { email: string; password: string; inviteCode: unknown } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'BAD_REQUEST', '请输入邮箱和密码');
  }
  const { email, password, inviteCode } = body as Record<string, unknown>;
  const normalized = normalizeEmail(email);
  if (!normalized || typeof password !== 'string') {
    throw new HttpError(400, 'BAD_REQUEST', '请输入有效的邮箱和密码');
  }
  return { email: normalized, password, inviteCode };
}

function invalidInvite(): HttpError {
  return new HttpError(400, 'INVALID_INVITE', '邀请码无效或已不可用');
}

async function createSession(redis: Redis, user: User): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const key = REDIS_KEYS.authSession(token);
  const data: Session = { userId: user.id, role: user.role };
  let result: string | null;
  try {
    result = await redis.set(key, JSON.stringify(data), 'EX', LIMITS.sessionTtlSeconds, 'NX');
  } catch (error) {
    // A timed-out SET may have reached Redis without returning a reply.
    await redis.del(key).catch(() => undefined);
    throw error;
  }
  if (result !== 'OK') throw new Error('Unable to allocate a unique session.');
  return token;
}

async function registerAccount({ mysql, redis }: AuthOptions, email: string, password: string, inviteCode: string) {
  const [eligible] = await mysql.execute<RowDataPacket[]>(`SELECT 1 FROM invite_codes WHERE ${usableInvite}`, [inviteCode]);
  if (!eligible.length) throw invalidInvite();

  const passwordHash = await hashPassword(password);
  const connection = await mysql.getConnection();
  let token: string | undefined;

  try {
    await connection.beginTransaction();
    const [claimed] = await connection.execute<ResultSetHeader>(`
      UPDATE invite_codes SET used_count = used_count + 1
      WHERE ${usableInvite}
    `, [inviteCode]);
    if (claimed.affectedRows !== 1) throw invalidInvite();

    const [inserted] = await connection.execute<ResultSetHeader>(`
      INSERT INTO users (email, password_hash, invite_code_id, created_at)
      SELECT ?, ?, id, UTC_TIMESTAMP(3) FROM invite_codes WHERE code = ?
    `, [email, passwordHash, inviteCode]);
    const user = await readUser(connection, safeId(inserted.insertId));
    if (!user) throw new Error('Unable to load new account.');

    // Keep SQL reversible until Redis has acknowledged the session, and never send the cookie before commit.
    token = await createSession(redis, user);
    await connection.commit();
    return { user, token };
  } catch (error) {
    await connection.rollback().catch(() => connection.destroy());
    if (token) await redis.del(REDIS_KEYS.authSession(token)).catch(() => undefined);
    if (isDuplicateKeyError(error)) throw new HttpError(409, 'EMAIL_EXISTS', '邮箱已注册');
    throw error;
  } finally {
    connection.release();
  }
}

export function registerAuthRoutes(app: FastifyInstance, options: AuthOptions): void {
  const { mysql, redis, cookieSecure } = options;
  app.register(cookie);
  app.decorateRequest('authUser', null);
  const { requireUser, requireAdmin } = createAuthHooks(options);
  const cookieOptions = { secure: cookieSecure, httpOnly: true, sameSite: 'lax', path: '/' } as const;

  app.post('/api/auth/register', async (request, reply) => {
    const { email, password, inviteCode } = parseCredentials(request.body);
    if ([...password.slice(0, 16)].length < 8) throw new HttpError(400, 'BAD_REQUEST', '密码至少需要 8 位');
    if (typeof inviteCode !== 'string' || !inviteCode.trim() || inviteCode.trim().length > 32) throw invalidInvite();

    const { user, token } = await registerAccount(options, email, password, inviteCode.trim());
    reply.setCookie(sessionCookie, token, { ...cookieOptions, maxAge: LIMITS.sessionTtlSeconds });
    return reply.code(201).send({ user });
  });

  app.post('/api/auth/login', {
    onRequest: async (request) => {
      const minute = Math.floor(Date.now() / loginWindowMs);
      const count = await redis.eval(countLogin, 1, `rl:login:${request.ip}:${minute}`);
      if (typeof count !== 'number') throw new Error('Redis returned an invalid login count.');
      if (count > 10) throw new HttpError(429, 'RATE_LIMITED', '登录尝试过多，请稍后再试');
    },
  }, async (request, reply) => {
    const { email, password } = parseCredentials(request.body);
    const [rows] = await mysql.execute<LoginRow[]>(
      'SELECT id, email, role, created_at, password_hash FROM users WHERE email = ?', [email],
    );
    const row = rows[0];
    const valid = await verifyPassword(row?.password_hash ?? dummyPasswordHash, password);
    if (!row || !valid) throw new HttpError(401, 'INVALID_CREDENTIALS', '邮箱或密码错误');

    const user = toUser(row);
    await mysql.execute('UPDATE users SET last_login_at = UTC_TIMESTAMP(3) WHERE id = ?', [user.id]);
    const token = await createSession(redis, user);
    return reply.setCookie(sessionCookie, token, { ...cookieOptions, maxAge: LIMITS.sessionTtlSeconds }).send({ user });
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const token = sessionToken(request);
    if (token) await redis.del(REDIS_KEYS.authSession(token));
    return reply.clearCookie(sessionCookie, cookieOptions).code(204).send();
  });

  app.get('/api/me', { preHandler: requireUser }, async (request) => ({ user: authenticatedUser(request) }));
  registerInviteRoutes(app, mysql, requireAdmin);
}
