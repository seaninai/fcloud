-- 验收段内存增量（2026-12-06 内存顶格调查）。
--
-- 背景：`task_ops.mem_peak_bytes` 取的是 cgroup 的 `memory.peak`，它是**任务开始以来的累计最大值**，
-- 单调不减。所以一条 `verify_browser` 的 mem_peak = 512Mi（正好等于 build 的 limits）并不能说明
-- 「浏览器这段吃了 512Mi」——很可能是 agent 阶段（npm install / 打包）先顶上去的。
-- 2026-12-05 的数据就是这样：3 条 ok=0 的 verify_browser 全程最高只到 252 MiB，峰值根本不是它们造成的。
--
-- 两列把口径拆开（两处都对 NULL 友好，读不到就 NULL，绝不因为统计让任务失败）：
--   mem_start_peak_bytes BIGINT UNSIGNED NULL —— 这段**开始时**的 memory.peak（基线）
--   mem_delta_bytes      INT UNSIGNED    NULL —— 这段**自己**涨了多少：end - start
--                                                 （end < start 视为读不到，记 NULL；0 是有效值 = 这段没涨）
-- 于是「这一步真的用了多少内存」= mem_delta_bytes，而 mem_peak_bytes 保持原义（累计峰值）。
--
-- 只有需要 delta 的 kind 有意义；exec_heavy 也写（它的前后采样本来就采到了，白算不如存下来）。
--
-- 必须能重入（api/src/migrate.ts 的约定）：information_schema 判断后再 PREPARE，已加过就 DO 0。
SET @ddl := (
  SELECT IF(
    COUNT(*) = 0,
    'ALTER TABLE task_ops
       ADD COLUMN mem_start_peak_bytes BIGINT UNSIGNED NULL AFTER mem_peak_bytes,
       ADD COLUMN mem_delta_bytes INT UNSIGNED NULL AFTER mem_start_peak_bytes',
    'DO 0'
  )
  FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'task_ops'
    AND column_name = 'mem_delta_bytes'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
