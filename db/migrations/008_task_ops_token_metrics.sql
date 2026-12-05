-- 重活令牌的排队时间与降级记录（PR #124 之后的可观测性）。
--
-- 背景：`task_ops` 记的是「这次重活用了多少资源」，但看不到**等令牌等了多久**。
-- 令牌开关打开后，某个 kind 的排队时间长说明份额不够；降级次数说明有多少次
-- 「等超时、没拿到令牌就照常执行」—— 那时沙箱是超额跑的，这个数字是限额是否合理的直接证据。
--
-- 两列：token_wait_ms / token_degraded
--   token_wait_ms  = 拿令牌排队等了多久（毫秒）
--                    **NULL = 不适用**：开关关闭、或这个 kind 本来就不占令牌（verify_video / exec_heavy）。
--                    与 0 不同：0 表示「申请了、立刻就拿到」（也要计入 P90 的样本）。
--   token_degraded = 1 表示「等超时、没拿到令牌就照常执行」（降级）。默认 0。
--                    不区分开关关闭：没降级就是 0，不适用也是 0 —— 它只回答
--                    「这次重活是不是在没令牌的情况下跑的」。
--
-- 统计口径（api/src/admin-ops.ts 的 summarizeOps）：
--   - 每个 kind 的 tokenWaitMs 用 avg / P90（NULL 不计入，与 cpu_ms 等一致）；
--   - 每个 kind 的 tokenDegraded 是**次数**（该 kind 里 token_degraded = 1 的条数）。
--
-- 与 007 一样：采样 / 落库失败都不能影响任务，本表只用于统计，不参与任务状态机。
--
-- **必须能重入**（api/src/migrate.ts 的约定）：MySQL 的 DDL 会隐式提交，
-- 「列已加上但没记进 schema_migrations」是真实会发生的状态（中途崩溃、或运维手跑过）。
-- MySQL 没有 ADD COLUMN IF NOT EXISTS，所以用 information_schema 判断后再 PREPARE 执行；
-- 已经加过就执行 DO 0。这样重复跑不会因为 ER_DUP_FIELDNAME 让迁移永久失败。
--
-- 注：不写中文 COMMENT —— 迁移是客户端逐行发送的，某些连接编码下中文 COMMENT 会报 1064；
-- 列含义就写在上面的注释里。
SET @ddl := (
  SELECT IF(
    COUNT(*) = 0,
    'ALTER TABLE task_ops
       ADD COLUMN token_wait_ms INT UNSIGNED NULL AFTER wall_ms,
       ADD COLUMN token_degraded TINYINT(1) NOT NULL DEFAULT 0 AFTER token_wait_ms',
    'DO 0'
  )
  FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'task_ops'
    AND column_name = 'token_wait_ms'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
