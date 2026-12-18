// 告警的阈值与节奏集中在这里，规则、循环和测试都引用同一份常量。
// 需求：worker 每 60 秒检查一次；同一类告警 30 分钟内只发一次。

/** 检查间隔。 */
export const ALERT_INTERVAL_MS = 60_000;

/** 同一类告警的去重窗口（秒）。 */
export const ALERT_DEDUPE_SECONDS = 30 * 60;

/** Redis 去重 key 前缀；key 只含告警类，不含任何动态数字 / URL / token。 */
export const ALERT_DEDUPE_KEY_PREFIX = 'alert:dedup:';

/** 失败率窗口：最近 30 分钟（按 finished_at）。 */
export const FAILURE_WINDOW_MINUTES = 30;
/** 失败数下限。 */
export const FAILURE_MIN_COUNT = 3;
/** 失败占比下限（百分数）：用整数比较避免浮点误差，文案也用它。 */
export const FAILURE_MIN_PERCENT = 30;
export const FAILURE_MIN_RATIO = FAILURE_MIN_PERCENT / 100;

/** 排队过久：queued 状态持续超过 20 分钟（按 updated_at，重试让回 queued 会刷新）。 */
export const QUEUE_STUCK_MINUTES = 20;

/**
 * OOM 事件回看窗口。
 * **必须小于 30 分钟去重窗口**：否则一个旧 OOM 会在去重过期后再次命中，形成每 30 分钟一次的重复告警。
 */
export const OOM_LOOKBACK_MS = 15 * 60_000;

/** 建沙箱连续失败阈值与「连续」的最长跨度。 */
export const SANDBOX_FAILURE_THRESHOLD = 3;
export const SANDBOX_FAILURE_WINDOW_MS = 10 * 60_000;

/** 备份：超过 26 小时没有成功就告警。 */
export const BACKUP_STALE_HOURS = 26;
export const BACKUP_STALE_MS = BACKUP_STALE_HOURS * 60 * 60_000;
export const BACKUP_CRONJOB_NAME = 'mysql-backup';
export const BACKUP_JOB_PREFIX = 'mysql-backup';

/** 磁盘使用率阈值（0~1）。 */
export const DISK_USAGE_THRESHOLD = 0.85;

/**
 * 重活令牌持有过久阈值（2026-12 漏洞 3）。
 *
 * 依据：一个重活正常最长的就是视频渲染 10 分钟上限（render_video 工具超时），
 * 15 分钟还在持续续约 → 这一步基本就是卡住了（死循环 / 卡 IO）。
 * 它占着内存名额，其他任务只能排队。
 */
export const HEAVY_HOLD_ALERT_MS = 15 * 60_000;

/** 单次 webhook 请求超时。必须小于 60 秒检查间隔，避免一次慢请求挂住下一轮。 */
export const WEBHOOK_TIMEOUT_MS = 5_000;

/** 单条消息的最大 UTF-8 字节数（企业微信 text 约 2048 字节）。 */
export const MESSAGE_MAX_BYTES = 2_000;
