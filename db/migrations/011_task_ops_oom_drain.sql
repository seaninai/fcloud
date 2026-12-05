-- 沙箱 OOM 观测（issue #141 问题 2）。
--
-- 背景：`task_ops.mem_peak_bytes` 只能说明「内存峰值到过多少」，说明不了「有没有被内核杀过」。
-- 线上 site 任务的 `memory.peak` 经常正好顶到 build profile 的 512Mi，
-- 但没有证据区分「正好用满、没出事」和「曾经被 OOM 杀过一次、任务重试后才成功」。
-- 没有这个数据就没法判断要不要把 build 提到 768Mi（那会把 build 并发从 3 降到 2）。
--
-- 三列：
--   oom_killed   TINYINT(1) NULL  —— 1 = 采到了 OOMKilled；0 = 采到了、明确没 OOM；
--                                  **NULL = 读不到**（老驱动没有 sampleOom / Pod 已删 / API 失败）
--   oom_count    INT UNSIGNED NULL —— 内核 OOM 计数（能读到时写，读不到 NULL）
--   drain        VARCHAR(64) NULL —— 排水记录（issue #141 问题 1）：
--                                  形如 `render->build/office 600s(timedout)` 或 `... (acquired)`；
--                                  NULL = 这次重活没有参与排水
--
-- **NULL 与 0 的区别很重要**：0 是「确实没 OOM」的正面证据，NULL 是「不知道」。
-- 所以统计时不能用 `SUM(oom_killed)` 当分母，要写成 `SUM(oom_killed=1) / COUNT(oom_killed IS NOT NULL)`。
--
-- 必须能重入（api/src/migrate.ts 的约定）：information_schema 判断后再 PREPARE，已加过就 DO 0。
SET @ddl := (
  SELECT IF(
    COUNT(*) = 0,
    'ALTER TABLE task_ops
       ADD COLUMN oom_killed TINYINT(1) NULL AFTER mem_peak_bytes,
       ADD COLUMN oom_count INT UNSIGNED NULL AFTER oom_killed,
       ADD COLUMN drain VARCHAR(64) NULL AFTER token_degraded',
    'DO 0'
  )
  FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'task_ops'
    AND column_name = 'oom_killed'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
