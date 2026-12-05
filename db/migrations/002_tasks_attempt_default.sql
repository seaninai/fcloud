-- issue #26：tasks.attempt 的默认值 0 违反 CONTRACTS §3（attempt 从 1 开始）。
-- 001_init.sql 里是 `attempt INT UNSIGNED NOT NULL DEFAULT 0`，api 建任务时又不显式写 attempt，
-- 于是任务一创建就是 attempt=0；api 发消息用的却是 attempt: 1，两处口径不一致。
-- 这里只改默认值（存量行不回填：worker 每次开始处理时会把当前 attempt 写回，见 markRunning）。
ALTER TABLE tasks
  MODIFY COLUMN attempt INT UNSIGNED NOT NULL DEFAULT 1;
