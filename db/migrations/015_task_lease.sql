-- 任务租约（2026-12 线上事故：一条消息超时，整个 worker 陪葬）。
--
-- 背景：RabbitMQ 默认 consumer_timeout = 30 分钟。任务「等沙箱容量（最多 30 分钟）+ 运行」
-- 超过 30 分钟没 ack，broker 关闭整个 channel，该 channel 上所有未 ack 的消息一起被退回。
-- worker 的 abortAll 又在 channel 一断就中止所有进行中的任务并销毁沙箱 —— 一个任务超时，
-- 同一个 worker 上的任务全部陪葬。
--
-- 修法之一是「断线不再连坐」：正在执行的任务继续跑，结束时若原 delivery 已失效（channel 关了）
-- 就不 ack，状态照常落库。broker 重投过来的那条由 lifecycle 第一步的「终态直接 ack 跳过」消化。
--
-- 但「不 ack」意味着同一任务可能同时被多个 worker 拿到（重投给别的 worker 时，原来那个还在跑）。
-- 所以要有一个**租约**来防重复接管：
--   heartbeat_at —— 运行中的 worker 每 30 秒更新一次；
--   重投接管（redelivered 且库里还是 running）只在 heartbeat_at 超过 2 分钟没更新时才允许。
-- 这样：
--   - 原来那个 worker 还活着 → 心跳新鲜 → 其他 worker 不接管（requeue / 延后）；
--   - 原来那个 worker 崩了 → 心跳停在崩溃那一刻 → 2 分钟后允许接管。
--
-- 语义与 NULL：
--   NULL = 从没跑过（还没被任何 worker 接过）；老数据（这次迁移之前就在 running 的任务）也是 NULL，
--         按「没有租约」处理（允许接管，与迁移前一致，不会把老任务卡死）。
--   非 NULL = 这一轮执行最后一次心跳的时刻。**任务结束后不清空**：残留的就是最后那次心跳，
--          LEASE_STALE_MS（2 分钟）一过自然过期；终态任务在重投路径第一步就被「终态跳过」吃掉，
--          走不到租约判断，留着不影响任何决策。
--
-- 必须能重入（api/src/migrate.ts 的约定）：information_schema 判断后再 PREPARE，已加过就 DO 0。
SET @ddl := (
  SELECT IF(
    COUNT(*) = 0,
    'ALTER TABLE tasks
       ADD COLUMN heartbeat_at DATETIME(3) NULL AFTER started_at',
    'DO 0'
  )
  FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'tasks'
    AND column_name = 'heartbeat_at'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 查「心跳是否新鲜」是重投接管路径上的热查询（每个重投都要看一眼）。
-- 只给 running 的行走索引：绝大多数任务是终态，全表索引没有必要。
SET @ddl := (
  SELECT IF(
    COUNT(*) = 0,
    'ALTER TABLE tasks ADD INDEX idx_tasks_running_heartbeat (status, heartbeat_at)',
    'DO 0'
  )
  FROM information_schema.statistics
  WHERE table_schema = DATABASE()
    AND table_name = 'tasks'
    AND index_name = 'idx_tasks_running_heartbeat'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
