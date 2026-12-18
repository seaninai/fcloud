// 启动期检查：缺大模型配置时 worker 要「活着但不领任务」，而不是退出。
//
// 背景（issue #16）：线上 LLM key 放在 Secret fcloud-llm 里，由用户自己创建。
// Secret 还没建时如果 worker 直接抛错退出，Pod 会 CrashLoop——重启解决不了缺配置，
// 只是把日志刷满。所以这里让进程保持运行，每分钟提示一次，用户建好 Secret 重启 Pod 即恢复。
//
// 这段逻辑单独放一个模块，是为了能不起进程、不开连接地测「会周期性提示、且永远不会退出」，
// 以及「缺配置时绝不调用 consume」。

/** 提示间隔：1 分钟。 */
export const MISSING_LLM_CONFIG_INTERVAL_MS = 60_000;

/**
 * 启动「缺配置」提示：立即打一行，之后每隔 intervalMs 打一行。
 * 返回停止函数；只打日志，不做任何退出操作。
 *
 * 定时器**不 unref**：这个模式下它是唯一保证进程存活的东西。
 * （别指望 MySQL / Redis / AMQP 的连接句柄——连接空闲断开或网络抖动后就没了，
 * 进程会以 exit 0 退出，k8s 重启一轮又一轮，日志里看像是没事在重启。）
 * 退出仍走 SIGTERM → shutdown() 里的 process.exit(0)，不会被这个定时器拖住。
 */
export function startMissingLlmConfigReporter(
  issue: string,
  log: (message: string) => void,
  intervalMs: number = MISSING_LLM_CONFIG_INTERVAL_MS,
): () => void {
  const say = (): void => {
    log(`${issue} → 不领任务，进程保持运行；建好 Secret fcloud-llm（LLM_BASE_URL / LLM_API_KEY）后重启 Pod 即恢复`);
  };
  say();
  const timer = setInterval(say, intervalMs);
  return () => clearInterval(timer);
}

/**
 * 遗留沙箱的回收周期（纯函数，便于单测）。
 *
 * 口径：
 *   - 上限 30 秒：至少每个 worker 心跳周期（workerHeartbeatMs，默认 20 秒）后不久就扫一次，
 *     失主沙箱能在一分钟内回收（以前是 staleMs / 2 ≈ 15 分钟，遗留沙箱能活将近一小时）；
 *   - 也不能比 workerOwnerGoneMs 还大 —— 那个阈值本身就是「多久算主人没了」，
 *     扫得比它还慢等于白白多一个中间状态。
 *   - 下限 1 秒：防配置成 0 / 负数之后变成忙循环。
 *
 * 两个配置都由 config.ts 解析（loadConfig 的顶层字段），
 * 不再用 k8s.ts 里那些写死的常量。
 */
export function reapIntervalFromConfig(
  cfg: { workerHeartbeatMs?: number; workerOwnerGoneMs?: number },
): number {
  const candidates = [REAP_MAX_INTERVAL_MS];
  const heartbeat = cfg.workerHeartbeatMs;
  if (typeof heartbeat === 'number' && Number.isFinite(heartbeat) && heartbeat > 0) candidates.push(heartbeat);
  const gone = cfg.workerOwnerGoneMs;
  if (typeof gone === 'number' && Number.isFinite(gone) && gone > 0) candidates.push(gone);
  return Math.max(1_000, Math.min(...candidates));
}

/** 回收周期上限：30 秒扫一次（遗留沙箱能在一分钟内回收）。 */
export const REAP_MAX_INTERVAL_MS = 30_000;

export type StartupMode = 'consuming' | 'waiting-for-llm';

/**
 * 断线重连后该不该重新领任务。
 *
 * 三种「先不领」都不能被重连绕过：正在退出、token 预算暂停、缺大模型配置。
 * 缺配置时若放行，broker 一次抖动就会拿空 baseUrl/apiKey 领任务，
 * 拉下来的任务必然失败，白烧 3 次 attempt 变 failed（issue #16 要求的反面）。
 */
export function shouldConsumeAfterReconnect(state: {
  stopping: boolean;
  paused: boolean;
  waitingForLlm: boolean;
}): boolean {
  return !state.stopping && !state.paused && !state.waitingForLlm;
}

/**
 * 启动分支：缺 LLM 配置就**不碰 consume**，只装上提示；否则开始消费。
 *
 * 单独抽出来是为了能断言这个门——issue 明确要求「缺 LLM key 时不领任务」要有测试，
 * 而 main.ts 本身有副作用（连库、连队列），不能直接 import 进来跑。
 */
export async function startInMode(opts: {
  /** checkLlmConfig() 的结果：null = 配置齐全。 */
  llmIssue: string | null;
  /** 真正开始消费（声明好的队列 + consume）。 */
  startConsuming: () => Promise<void>;
  /** 缺配置时调用一次，用来装每分钟提示。 */
  onMissingConfig: (issue: string) => void;
}): Promise<StartupMode> {
  if (opts.llmIssue) {
    opts.onMissingConfig(opts.llmIssue);
    return 'waiting-for-llm';
  }
  await opts.startConsuming();
  return 'consuming';
}
