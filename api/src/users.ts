import { hash, verify } from '@node-rs/argon2';
import type { User, UserRole } from '@fcloud/shared';
import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';

export interface UserRow extends RowDataPacket {
  id: number;
  email: string;
  role: UserRole;
  created_at: Date;
}

export function normalizeEmail(email: unknown): string | undefined {
  if (typeof email !== 'string') return;
  const normalized = email.trim().toLowerCase();
  if (normalized.length <= 255 && /^[^\s@\p{C}]+@[^\s@\p{C}]+\.[^\s@\p{C}]+$/u.test(normalized)) return normalized;
}

export function hashPassword(password: string): Promise<string> {
  // The binding defaults to Argon2id. Keep the costs aligned with the dummy login hash.
  return hash(password, { memoryCost: 19_456, timeCost: 2, parallelism: 1 });
}

export function verifyPassword(hash: string, password: string): Promise<boolean> {
  return verify(hash, password);
}

export function safeId(id: number): number {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('Database returned an invalid identifier.');
  return id;
}

export function toUser(row: UserRow): User {
  return { id: safeId(row.id), email: row.email, role: row.role, createdAt: row.created_at.toISOString() };
}

export async function readUser(db: Pool | PoolConnection, id: number): Promise<User | undefined> {
  const [rows] = await db.execute<UserRow[]>('SELECT id, email, role, created_at FROM users WHERE id = ?', [id]);
  return rows[0] && toUser(rows[0]);
}
