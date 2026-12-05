// e2e 数据播种（issue #41）：建表之后插入一个可用的邀请码 + 一个管理员账号。
//
// 为什么单独一个脚本而不走 MySQL 的 initdb 目录：
//   initdb 只执行该目录里的顶层 .sql，不递归子目录，而 db/migrations 是一组文件；
//   把它们逐个复制到 initdb 又要额外维护副本。改用迁移脚本 + 这里的 INSERT 更直接，
//   而且天然幂等（ON DUPLICATE KEY UPDATE），跑几次都行。
//
// 管理员账号（「重活统计」页的 e2e 用）：密码每次运行随机生成（见 stack.ts 的
// E2E_ADMIN_PASSWORD），直接用 api 的 hashPassword，口径与 create-admin 一致。
//
// 连接串从 MYSQL_URL 读（stack.ts 传进来），脚本里没有任何地址或密码。
import { createConnection } from 'mysql2/promise';
import { hashPassword } from '../../api/src/users.js';
import { E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD, E2E_INVITE_CODE } from './stack.js';

async function main(): Promise<void> {
  const url = process.env.MYSQL_URL;
  if (!url) throw new Error('缺少 MYSQL_URL（由 web/e2e/stack.ts 传入）');

  const connection = await createConnection({ uri: url, connectTimeout: 10_000 });
  try {
    await connection.execute(
      `INSERT INTO invite_codes (code, created_by, max_uses, used_count)
       VALUES (?, NULL, 1000, 0)
       ON DUPLICATE KEY UPDATE max_uses = 1000, used_count = 0, expires_at = NULL`,
      [E2E_INVITE_CODE],
    );

    // 管理员账号：幂等（重复跑只更新密码哈希与角色）。
    const passwordHash = await hashPassword(E2E_ADMIN_PASSWORD);
    await connection.execute(
      `INSERT INTO users (email, password_hash, role) VALUES (?, ?, 'admin')
       ON DUPLICATE KEY UPDATE role = 'admin', password_hash = VALUES(password_hash)`,
      [E2E_ADMIN_EMAIL, passwordHash],
    );
  } finally {
    await connection.end();
  }
  console.log('[e2e] 邀请码与管理员账号已就绪');
}

main().catch((error: unknown) => {
  console.error(`[e2e] 播种失败：${(error as Error).message}`);
  process.exitCode = 1;
});
