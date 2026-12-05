-- 告警查询索引（worker 每 60 秒跑一次两条聚合查询）。
--
-- 失败率：WHERE status IN ('failed','done') AND finished_at >= NOW() - 30min
--   → (status, finished_at) 让范围过滤走索引，而不是扫所有终态行。
-- 排队：WHERE status = 'queued' AND updated_at <= NOW() - 20min
--   → (status, updated_at) 只扫 queued 行，且时间条件在索引里完成。
--
-- 与 009 一样逐列守卫：文件可以重复执行，部分执行失败后也能再跑。
SET @ddl := (SELECT IF(COUNT(*) = 0,
  'ALTER TABLE tasks ADD INDEX idx_tasks_status_finished (status, finished_at)', 'DO 0')
  FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'tasks' AND index_name = 'idx_tasks_status_finished');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @ddl := (SELECT IF(COUNT(*) = 0,
  'ALTER TABLE tasks ADD INDEX idx_tasks_status_updated (status, updated_at)', 'DO 0')
  FROM information_schema.statistics
  WHERE table_schema = DATABASE() AND table_name = 'tasks' AND index_name = 'idx_tasks_status_updated');
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;
