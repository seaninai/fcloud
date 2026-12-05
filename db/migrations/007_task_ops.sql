-- issue #115：按工具调用记录重活占用。
--
-- #113 已经按「agent 阶段 / 验收阶段」记了 CPU，但视频渲染被算进 agent 阶段，
-- 截图和转 PDF 也混在一起。要按重量分配「重活令牌」，需要知道**每一次重活**各自占多少。
--
-- 一行 = 一次重活（验收步骤一次、render_video 一次、耗时 >5s 的 exec 一次）。
-- kind 取值见 worker/src/agent/ops.ts 的 OP_KINDS：
--   verify_browser  浏览器验收（截图、console / 请求 / 溢出 / 断链）
--   verify_document Office 验收（unzip 解析 + LibreOffice 转 PDF + pdftoppm）
--   verify_video    视频验收（ffprobe + 抽帧 + 比帧）
--   render_video    视频渲染（agent 的 render_video 工具，Codex 的 #114）
--   exec_heavy      耗时 >5 秒的 exec 命令
--
-- cpu_ms / mem_peak_bytes / wall_ms 允许 NULL：采样读不到就记 NULL（与 0 不同，0 = 读到了但没消耗）。
-- detail 是附加说明，目前只用于 exec_heavy 的命令文本（截断到 200 字）。
--   **原 issue 的列清单里没有它，但第 3 条要求「命令文本截断到 200 字存进去」**，
--   两者冲突，按第 3 条加一列并在这里注明。
--
-- 采样与落库失败都不允许影响任务（worker 侧只 warn），所以本表只用于统计，不参与任务状态机。
CREATE TABLE IF NOT EXISTS task_ops (
  id             BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  task_id        CHAR(26)        NOT NULL,
  kind           ENUM('verify_browser','verify_document','verify_video','render_video','exec_heavy') NOT NULL,
  cpu_ms         INT UNSIGNED    NULL,
  mem_peak_bytes BIGINT UNSIGNED NULL,
  wall_ms        INT UNSIGNED    NULL,
  ok             TINYINT(1)      NOT NULL DEFAULT 1,
  detail         VARCHAR(200)    NULL,
  created_at     DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  -- 任务详情按任务查 ops；ops-stats 按 kind + 近 7 天查
  KEY idx_ops_task (task_id, id),
  KEY idx_ops_kind_time (kind, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
