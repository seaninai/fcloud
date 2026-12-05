-- 按用户的限制覆盖（压测 / 临时提额用）。
--
-- 三列都可空，**NULL = 用全站默认**：
--   max_running        同时进行中的任务上限（默认 LIMITS.maxRunningPerUser = 2，见 packages/shared）
--   submits_per_minute 每分钟提交次数上限（默认 LIMITS.submitsPerMinute = 6）
--   daily_token_budget 每日 token 额度（默认 DAILY_TOKEN_BUDGET_PER_USER，k8s/20-app-config.yaml）
--
-- 0 不是合法值：覆盖时 api 只接受 >= 1 的整数（0 等于「永远不让用」，要停用账号请用其它手段）。
-- 读的地方：api 提交（并发 / 频率 / 每日额度）与 worker 的每日额度兜底；NULL 时回落默认。
--
-- 与 008 一样必须能重入：MySQL 没有 ADD COLUMN IF NOT EXISTS，
-- 「列已加上但没记进 schema_migrations」是真实会发生的状态（中途崩溃、或运维手跑过）。
-- 三列**各自**一个 information_schema 守卫：上次只完成一列 / 手工只加了一列时，其余列还要能补上。
-- 注：不写中文 COMMENT —— 迁移是客户端逐行发送的，某些连接编码下中文 COMMENT 会报 1064。

SET @ddl := (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE users ADD COLUMN max_running INT UNSIGNED NULL AFTER role',
    'DO 0')
  FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'max_running'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @ddl := (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE users ADD COLUMN submits_per_minute INT UNSIGNED NULL AFTER max_running',
    'DO 0')
  FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'submits_per_minute'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @ddl := (
  SELECT IF(COUNT(*) = 0,
    'ALTER TABLE users ADD COLUMN daily_token_budget BIGINT UNSIGNED NULL AFTER submits_per_minute',
    'DO 0')
  FROM information_schema.columns
  WHERE table_schema = DATABASE() AND table_name = 'users' AND column_name = 'daily_token_budget'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
