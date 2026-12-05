-- issue #110 第 2 步：记录每个任务的沙箱实测占用（攒一周数据后再按类型调 requests / limits / 配额）。
--
-- 数据来自沙箱 Pod 的 cgroup（worker 在销毁沙箱前读一次），按环节分开记：
--   sandbox_cpu_ms        —— **agent 阶段**的 CPU（写代码、等模型）：开始验收前 - 沙箱建好后
--   sandbox_verify_cpu_ms —— **验收阶段**的 CPU（截图 / 转 PDF / 渲染，含验收不过后的修复轮）
--   sandbox_mem_peak_bytes —— memory.peak（cgroup 累计峰值，任务结束时读）
--   sandbox_wall_ms       —— 任务 wall time（开始执行到写终态）
--
-- 三个值都允许 NULL：cgroup 读不到（老内核只有 v1、权限不对、沙箱已崩）时记为 NULL，
-- **不能让任务因此失败**。NULL 与 0 的含义不同：0 = 读到了但没消耗，NULL = 没读到。
--
-- INT UNSIGNED 够存 CPU 毫秒（49 天）与 wall time；memory.peak 用 BIGINT UNSIGNED（GiB 级留余量）。
ALTER TABLE tasks
  ADD COLUMN sandbox_cpu_ms        INT UNSIGNED    NULL AFTER tokens_out,
  ADD COLUMN sandbox_verify_cpu_ms INT UNSIGNED    NULL AFTER sandbox_cpu_ms,
  ADD COLUMN sandbox_mem_peak_bytes BIGINT UNSIGNED NULL AFTER sandbox_verify_cpu_ms,
  ADD COLUMN sandbox_wall_ms       INT UNSIGNED    NULL AFTER sandbox_mem_peak_bytes;
