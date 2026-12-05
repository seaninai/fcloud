import { randomInt } from 'node:crypto';
import type { Invite } from '@fcloud/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { HttpError } from './http-error.js';
import { isDuplicateKeyError } from './mysql.js';
import { safeId } from './users.js';

interface InviteRow extends RowDataPacket {
  id: number;
  code: string;
  max_uses: number;
  used_count: number;
  expires_at: Date | null;
  created_at: Date;
}

const columns = 'id, code, max_uses, used_count, expires_at, created_at';
const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const maxUsesLimit = 4_294_967_295;
const millisecondsPerDay = 86_400_000;
const maxMysqlDatetime = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

function parseInviteOptions(body: unknown): { maxUses: number; expiresAt: Date | null } {
  if (body === undefined) return { maxUses: 1, expiresAt: null };
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'BAD_REQUEST', '请输入有效的邀请码参数');
  }

  const { maxUses = 1, expiresInDays } = body as Record<string, unknown>;
  if (typeof maxUses !== 'number' || !Number.isInteger(maxUses) || maxUses < 1 || maxUses > maxUsesLimit) {
    throw new HttpError(400, 'BAD_REQUEST', `maxUses 必须是 1 到 ${maxUsesLimit} 的整数`);
  }
  if (expiresInDays === undefined) return { maxUses, expiresAt: null };
  const now = Date.now();
  const maxExpiryDays = Math.floor((maxMysqlDatetime - now) / millisecondsPerDay);
  if (typeof expiresInDays !== 'number' || !Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > maxExpiryDays) {
    throw new HttpError(400, 'BAD_REQUEST', `expiresInDays 必须是 1 到 ${maxExpiryDays} 的整数`);
  }
  return { maxUses, expiresAt: new Date(now + expiresInDays * millisecondsPerDay) };
}

function toInvite(row: InviteRow): Invite {
  return {
    id: safeId(row.id),
    code: row.code,
    maxUses: row.max_uses,
    usedCount: row.used_count,
    expiresAt: row.expires_at?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
  };
}

async function createInvite(mysql: Pool, adminId: number, maxUses: number, expiresAt: Date | null): Promise<Invite> {
  for (let attempt = 0; attempt < 5; attempt++) {
    let code = '';
    for (let index = 0; index < 12; index++) code += alphabet.charAt(randomInt(alphabet.length));

    try {
      const [result] = await mysql.execute<ResultSetHeader>(`
        INSERT INTO invite_codes (code, created_by, max_uses, expires_at, created_at)
        VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3))
      `, [code, adminId, maxUses, expiresAt]);
      const [rows] = await mysql.execute<InviteRow[]>(`SELECT ${columns} FROM invite_codes WHERE id = ?`, [safeId(result.insertId)]);
      if (!rows[0]) throw new Error('Unable to load new invitation.');
      return toInvite(rows[0]);
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
    }
  }

  throw new Error('Unable to allocate a unique invitation code.');
}

export function registerInviteRoutes(
  app: FastifyInstance,
  mysql: Pool,
  requireAdmin: (request: FastifyRequest) => Promise<void>,
): void {
  app.post('/api/admin/invites', { preHandler: requireAdmin }, async (request, reply) => {
    const admin = request.authUser;
    if (!admin) throw new Error('Admin authorization did not set the account.');
    const { maxUses, expiresAt } = parseInviteOptions(request.body);
    const invite = await createInvite(mysql, admin.id, maxUses, expiresAt);
    return reply.code(201).send({ invite });
  });

  app.get('/api/admin/invites', { preHandler: requireAdmin }, async () => {
    const [rows] = await mysql.query<InviteRow[]>(`SELECT ${columns} FROM invite_codes ORDER BY id DESC`);
    return { invites: rows.map(toInvite) };
  });
}
