// 把配置里的「重活令牌开关」变成 lifecycle 能用的闸门（issue：沙箱只在重活时占份额）。
//
// 这里只做一件事：`heavyGateFromConfig(config, redis, log)` ——
//   - `HEAVY_TOKEN_ENABLED=false`（默认）→ 返回 undefined，lifecycle 完全跳过闸门，
//     **线上行为与接入前一字不差**；
//   - 打开 → 返回一个基于 Redis 加权信号量的闸门：只拦 verify_browser / verify_document /
//     render_video，别的 kind 直接放行；拿不到令牌就排到上限后抛 HeavyBusyError（**不再降级执行**）。
//
// 注意：这一版是「先接入、不上线」的框架。打开开关之前要先确认：
//   1. Redis 里 heavy:* 几个键没人手工改过；
//   2. 观察 used / queued（可下一步加管理后台展示）；
//   3. 先在小流量（比如只开一个 worker 副本）验证，再全量。
import type { HeavyRedis, HeavyTokenOptions, HeavyTokens } from './heavy-token.js';
import { createHeavyTokens, createRedisHeavyStore, isHeavyKind } from './heavy-token.js';
import type { OpsHeavyGate } from '../agent/ops.js';

/** 配置里与令牌相关的部分（由 loadConfig 提供）。 */
export interface HeavyTokenConfig {
  /** 总开关，默认 false。 */
  enabled: boolean;
  /** 总份额，默认 3。 */
  total: number;
  /** 各 kind 权重（默认 截图 1 / PDF 1 / 视频 3 / 截预览帧 3 / 装依赖·构建 1）。 */
  weights: { verify_browser: number; verify_document: number; render_video: number; preview_video: number; exec_build: number };
  /** 租约时长（毫秒）。 */
  leaseMs: number;
  /** 心跳间隔（毫秒）。 */
  heartbeatMs: number;
  /** 排队等令牌的上限（毫秒）。**拿不到就抛 HeavyBusyError，绝不放行**。 */
  acquireTimeoutMs: number;
  /** 排队总上限（毫秒）；与 acquireTimeoutMs 同义（新名字）。 */
  maxQueueMs?: number;
  /** 排队轮询间隔（毫秒，默认 250）。压测 / 联调可调小。 */
  pollMs: number;
  /** 排队者存活键有效期（毫秒，默认 30s）。worker 被 kill -9 后靠它清掉僵尸队首。 */
  queueAliveMs: number;
}

/**
 * 由配置 + Redis 造闸门。**开关关闭时返回 undefined**（类型上就是「没有闸门」）。
 *
 * 返回值里的 `tokens` 就是闸门内部那一份令牌器 —— 观测（used / queued）与限制是同一份状态，
 * 不要另外 new 一个（那会各建一套心跳与 id 计数，看到的数字也会不一样）。
 *
 * `redis` 用 HeavyRedis（ioredis 实例直接传即可）：只用到 eval / set（PX）。
 */
export function heavyGateFromConfig(
  config: HeavyTokenConfig,
  redis: HeavyRedis,
  log: (msg: string) => void = () => {},
): (OpsHeavyGate & { tokens: HeavyTokens }) | undefined {
  if (!config.enabled) return undefined;

  const tokens: HeavyTokens = createHeavyTokens(createRedisHeavyStore(redis), {
    total: config.total,
    weights: config.weights as HeavyTokenOptions['weights'],
    leaseMs: config.leaseMs,
    heartbeatMs: config.heartbeatMs,
    // 2026-12：以前的「拿不到就放行」后门已删除。现在超限就抛 HeavyBusyError，
    // 由 lifecycle 存检查点后重排（宁可晚一点，不能超卖内存）。
    maxQueueMs: config.maxQueueMs ?? config.acquireTimeoutMs,
    pollMs: config.pollMs,
    queueAliveMs: config.queueAliveMs,
    log,
  });

  return {
    tokens,
    isHeavy: (kind) => isHeavyKind(kind),
    async acquire(kind, acquireOpts) {
      // isHeavyKind 与 HeavyKind 的集合一致；这里再判一次是为了类型安全
      if (!isHeavyKind(kind)) return null;
      // 拿不到（排队超限 / Redis 挂了）：**抛 HeavyBusyError**，不再降级执行。
      const lease = await tokens.acquire(kind, acquireOpts);
      return async () => {
        await lease.release();
      };
    },
  };
}
