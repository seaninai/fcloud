// 告警两条聚合 SQL 的执行级测试（真 MySQL）。
//
// 默认跳过；本地跑：
//   QUEUE_INT_TEST=1 npm run -w worker test:int -- src/db/mysql.alerts.int.test.ts
//
// 用一个临时数据库（跑完 drop），不碰共享的 fcloud 库。默认连本地 docker-compose.dev.yml 的 root/root；
// 可用 ALERT_TEST_MYSQL_URL 覆盖（形如 mysql://root:root@127.0.0.1:3306）。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import mysql from 'mysql2/promise';
import { ulid } from 'ulid';
import { createDb, type Db } from './mysql.js';

const runnable = process.env.QUEUE_INT_TEST === '1';
const HOST_URL = process.env.ALERT_TEST_MYSQL_URL ?? 'mysql://root:root@127.0.0.1:3306';
const DB_NAME = `fcloud_alert_int_${Date.now().toString(36)}`;

function connectionOptions(url: string): mysql.ConnectionOptions {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: Number(parsed.port || 3306),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
  };
}

describe.runIf(runnable)('告警统计 SQL（真 MySQL）', () => {
  let admin: mysql.Connection;
  let conn: mysql.Connection;
  let db: Db;

  const insertTask = async (row: {
    type: string;
    status: string;
    createdAgo: number;
    updatedAgo: number;
    finishedAgo?: number;
    startedAgo?: number;
  }): Promise<string> => {
    const id = ulid();
    const conversationId = ulid();
    const started = row.startedAgo === undefined ? 'NULL' : `NOW(3) - INTERVAL ${row.startedAgo} MINUTE`;
    const finished = row.finishedAgo === undefined ? 'NULL' : `NOW(3) - INTERVAL ${row.finishedAgo} MINUTE`;
    await conn.query(
      `INSERT INTO tasks
         (id, conversation_id, user_id, type, status, prompt, created_at, started_at, finished_at, updated_at)
       VALUES (?, ?, 1, ?, ?, 'x',
               NOW(3) - INTERVAL ${row.createdAgo} MINUTE, ${started}, ${finished},
               NOW(3) - INTERVAL ${row.updatedAgo} MINUTE)`,
      [id, conversationId, row.type, row.status],
    );
    return id;
  };

  beforeAll(async () => {
    admin = await mysql.createConnection({ ...connectionOptions(HOST_URL), multipleStatements: true });
    await admin.query(`DROP DATABASE IF EXISTS \`${DB_NAME}\``);
    await admin.query(`CREATE DATABASE \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);

    const parsed = new URL(HOST_URL);
    conn = await mysql.createConnection({
      ...connectionOptions(HOST_URL),
      database: DB_NAME,
      multipleStatements: true,
    });
    const migrationPath = fileURLToPath(new URL('../../../db/migrations/001_init.sql', import.meta.url));
    await conn.query(readFileSync(migrationPath, 'utf8'));
    // 010 的索引迁移是幂等的：连跑两次不应报错（部署重跑安全）
    const indexMigration = readFileSync(
      fileURLToPath(new URL('../../../db/migrations/010_alert_indexes.sql', import.meta.url)),
      'utf8',
    );
    await conn.query(indexMigration);
    await conn.query(indexMigration);

    db = createDb(
      `mysql://${encodeURIComponent(parsed.username)}:${encodeURIComponent(parsed.password)}@${parsed.hostname}:${parsed.port || 3306}/${DB_NAME}?allowPublicKeyRetrieval=true`,
    );

    // 最近 30 分钟：3 failed + 7 done；另有 1 个 31 分钟前的 done 和 1 个 canceled（都不应计数）
    await insertTask({ type: 'site', status: 'failed', createdAgo: 40, updatedAgo: 10, finishedAgo: 10 });
    await insertTask({ type: 'site', status: 'failed', createdAgo: 35, updatedAgo: 5, finishedAgo: 5 });
    await insertTask({ type: 'video', status: 'failed', createdAgo: 30, updatedAgo: 1, finishedAgo: 1 });
    for (let i = 0; i < 7; i += 1) {
      await insertTask({
        type: 'site',
        status: 'done',
        createdAgo: 50 - i,
        updatedAgo: 20 - i,
        finishedAgo: 20 - i,
      });
    }
    await insertTask({ type: 'site', status: 'done', createdAgo: 61, updatedAgo: 31, finishedAgo: 31 });
    await insertTask({ type: 'site', status: 'canceled', createdAgo: 30, updatedAgo: 2, finishedAgo: 2 });

    // 排队：site 25 分钟、video 21 分钟命中；slides 19 分钟、running 30 分钟不命中
    await insertTask({ type: 'site', status: 'queued', createdAgo: 25, updatedAgo: 25 });
    await insertTask({ type: 'video', status: 'queued', createdAgo: 21, updatedAgo: 21 });
    await insertTask({ type: 'slides', status: 'queued', createdAgo: 19, updatedAgo: 19 });
    await insertTask({ type: 'site', status: 'running', createdAgo: 30, updatedAgo: 30, startedAgo: 29 });
  }, 60_000);

  afterAll(async () => {
    await db?.close().catch(() => {});
    await conn?.end().catch(() => {});
    await admin?.query(`DROP DATABASE IF EXISTS \`${DB_NAME}\``).catch(() => {});
    await admin?.end().catch(() => {});
  }, 60_000);

  it('010 索引迁移幂等：两条查询索引都存在', async () => {
    const [rows] = await conn.query<mysql.RowDataPacket[]>(
      `SELECT DISTINCT index_name AS idx_name FROM information_schema.statistics
        WHERE table_schema = DATABASE() AND table_name = 'tasks'
          AND index_name IN ('idx_tasks_status_finished', 'idx_tasks_status_updated')`,
    );
    expect(rows.map((row) => String(row.idx_name)).sort()).toEqual([
      'idx_tasks_status_finished',
      'idx_tasks_status_updated',
    ]);
  });

  it('失败率：finished_at 30 分钟窗口、done+failed 分母、排除 canceled', async () => {
    await expect(db.getAlertTaskStats(30)).resolves.toEqual({ failed: 3, done: 7 });
  });

  it('排队：updated_at 超过 20 分钟、按类型聚合', async () => {
    const rows = await db.getStaleQueuedTasks(20);
    expect(rows).toHaveLength(2);
    const site = rows.find((row) => row.type === 'site');
    const video = rows.find((row) => row.type === 'video');
    expect(site?.count).toBe(1);
    expect(site?.oldestMinutes).toBeGreaterThan(24.9);
    expect(site?.oldestMinutes).toBeLessThan(25.2);
    expect(video?.count).toBe(1);
    expect(video?.oldestMinutes).toBeGreaterThan(20.9);
    expect(video?.oldestMinutes).toBeLessThan(21.2);
  });

  it('requeueTask 刷新 updated_at：刚让回队列的任务不算排队过久', async () => {
    // 模拟一个跑了很久、被容量等待让回 queued 的任务
    const id = await insertTask({ type: 'site', status: 'running', createdAgo: 30, updatedAgo: 25, startedAgo: 24 });
    await db.requeueTask(id);

    const [rows] = await conn.query<mysql.RowDataPacket[]>(
      'SELECT status, started_at, TIMESTAMPDIFF(SECOND, updated_at, NOW(3)) AS age_seconds FROM tasks WHERE id = ?',
      [id],
    );
    expect(rows[0]?.status).toBe('queued');
    expect(rows[0]?.started_at).toBeNull();
    // updated_at 已被 ON UPDATE 刷新（几秒内），不会因为 created_at 很旧而误报
    expect(Number(rows[0]?.age_seconds)).toBeLessThan(60);

    const stale = await db.getStaleQueuedTasks(20);
    expect(stale.find((row) => row.type === 'site' && row.count > 1)).toBeUndefined();
  });
});
