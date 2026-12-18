// 从环境变量读 worker 的配置。密钥只从 env 取，任何日志 / 错误信息都不带它们。
import { isFakeProviderEnabled, resolveLlmProvider, type LlmProvider } from './llm/provider.js';
import type { HeavyTokenConfig } from './queue/heavy-gate.js';
import { WEBHOOK_KINDS, type AlertConfig, type WebhookKind } from './alerts/types.js';
import { parseReasoningEffort, type ReasoningEffort } from '@fcloud/shared';

export interface WorkerConfig {
  llm: {
    baseUrl: string;
    apiKey: string;
    model: string;
    maxOutputTokens: number;
    reasoningEffort: ReasoningEffort | null;
    /** provider 选择（issue #41）：openai（默认）/ fake（仅 NODE_ENV=test）。 */
    provider: LlmProvider;
    /** 模型调用排队（3.5.0）：全局同时在途的模型请求上限；0 = 关闭。 */
    concurrencyTotal: number;
    /** 只给对话用的名额数（任务最多用 total - reserved）。 */
    concurrencyReservedInteractive: number;
    /** 3.9.0：调用结束后名额再保留多久（毫秒），对齐网关的释放延迟。 */
    releaseHoldMs: number;
  };
  agent: {
    maxTurns: number;
    /**
     * 单任务累计「成本」上限。成本 = 未命中缓存的 prompt + completion + cached × 0.1
     * （命中前缀缓存便宜一个数量级，按裸 token 会把长任务提前撞线）。
     */
    maxTokens: number;
    /** 单任务总时长上限（毫秒），0 = 不限。 */
    maxDurationMs: number;
    /** 3.12.0：到上限时产物还不存在，再给多久抢救（毫秒），0 = 关闭。 */
    rescueMs: number;
  };
  context: {
    contextWindow: number;
  };
  sandbox: {
    driver: string;
    image: string;
    user: string;
    maxContainers: number;
    /** 遗留沙箱判定时长（毫秒）。 */
    staleMs: number;
    /**
     * docker 驱动建容器时的名字前缀（issue #41）。
     * 默认 fcloud-sandbox；e2e 用独立前缀，结束后按前缀定向清理，不会误删别人的沙箱。
     */
    namePrefix: string;
  };
  mysql: { url: string };
  redis: { url: string };
  amqp: { url: string };
  s3: {
    endpoint: string;
    accessKey: string;
    secretKey: string;
    region: string;
  };
  queue: {
    /**
     * 同时领几个任务。**必须与沙箱配额对齐**（issue #109）：
     * k8s 生产配置（k8s/20-app-config.yaml）按 sandbox-quota pods 6 / 3000m / 3072Mi 设为 6；
     * 代码默认仍是 3（本地 docker 小机器更稳）。
     * prefetch 大于这个数，多领到的任务只能等容量（issue #109 已让它们原地等、不丢位置），
     * 但会白占着消息、拉长排队感知时长。
     * office（512Mi，2026-12-06 从 1Gi 降下来，理由见 docs/CAPACITY-JOURNEY.md §9）与 render（1.5Gi / 1.5 核）占得更多，混合时容量更紧 —— 由容量等待兜住。
     * 改这里时一起改 k8s/20-app-config.yaml 的 WORKER_PREFETCH 和 01-sandbox-quota.yaml。
     */
    prefetch: number;
    /** 全站每日 token 总闸，超过后暂停领新任务（防费用失控）。 */
    dailyTokenBudget: number;
    /** 单个用户每日 token 额度（issue #77）：超额只拒该用户的任务。 */
    dailyTokenBudgetPerUser: number;
    /** 暂停后多久再检查一次（毫秒）。 */
    budgetCheckIntervalMs: number;
    /** 沙箱容量不足时的等待策略（issue #109）。 */
    capacity: {
      /** 第一次重试前的等待（默认 5s，之后翻倍）。 */
      retryBaseMs: number;
      /** 单次等待上限（默认 30s）。 */
      retryMaxMs: number;
      /** 最多原地等多久（默认 30 分钟），超过才退回 retry 队列。 */
      maxWaitMs: number;
    };
  };
  /** 产物网址前缀：<filesBaseUrl>/<taskId>/ */
  filesBaseUrl: string;
  /**
   * web_search 的第三方兜底（360 资讯/网页）。**默认关闭**：只有 WEB_SEARCH_360=true
   * 才开启；totalTimeoutMs 是整次搜索的硬上限（默认 40s），避免多后端回退拖长任务。
   */
  webSearch: { thirdPartyFallback: boolean; totalTimeoutMs: number };
  /** 优雅退出时等进行中任务结束的上限（毫秒）。 */
  shutdownGraceMs: number;
  /**
   * 重活令牌（沙箱只在重活时占 CPU 份额）。
   *
   * **enabled 默认 false**：不打开时 lifecycle 完全跳过闸门，线上行为与接入前一字不差。
   * 这一版只做接入 + 框架，开关留给后续任务打开并观察。
   */
  heavyTokens: HeavyTokenConfig;
  /**
   * 2026-12（漏洞 3）：重活令牌持有过久的告警阈值（毫秒）。
   * 取 15 分钟：视频渲染上限 10 分钟，再长基本就是卡住。
   */
  heavyHoldAlertMs: number;
  /**
   * 2026-12（漏洞 4）：worker 心跳节奏与「owner 真的死了」的阈值。
   * 心跳 20 秒一次、键 TTL 60 秒；owner 心跳消失超过 2 分钟才回收它的沙箱。
   */
  workerHeartbeatMs: number;
  workerOwnerGoneMs: number;
  /** 告警推送（ALERT_WEBHOOK_URL 为空 = 整个功能关闭）。 */
  alerts: AlertConfig;
}

const num = (value: string | undefined, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** 允许显式 0（0 = 不限）；只有没设/非法时才用默认值。 */
const numAllowZero = (value: string | undefined, fallback: number): number => {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const str = (value: string | undefined): string => (value ?? '').trim();

/**
 * 解析告警配置（不抛错）。
 *
 * 告警是可选功能：配置缺失 / 非法时禁用并给出 issue，由启动层打一条 warn，
 * **不能让 worker 因为 webhook 配错而 CrashLoop**。URL 为空时 kind 随便填都按「功能关闭」处理。
 * issue 文案里只出现变量名与规则，不出现 URL 本身（URL 可能含 token）。
 */
export function parseAlertConfig(env: NodeJS.ProcessEnv = process.env): AlertConfig {
  const webhookUrl = str(env.ALERT_WEBHOOK_URL);
  if (!webhookUrl) {
    return {
      enabled: false,
      webhookUrl: '',
      webhookKind: 'generic',
      telegramChatId: '',
      issue: null,
    };
  }

  const rawKind = str(env.ALERT_WEBHOOK_KIND).toLowerCase();
  let issue: string | null = null;
  let webhookKind: WebhookKind = 'generic';
  if (rawKind === '') {
    webhookKind = 'generic';
  } else if ((WEBHOOK_KINDS as readonly string[]).includes(rawKind)) {
    webhookKind = rawKind as WebhookKind;
  } else {
    issue = `ALERT_WEBHOOK_KIND=${rawKind} 非法（可选：${WEBHOOK_KINDS.join(' / ')}）`;
  }

  let parsed: URL | null = null;
  try {
    parsed = new URL(webhookUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      issue ??= 'ALERT_WEBHOOK_URL 必须是 http(s) 地址';
    }
  } catch {
    issue ??= 'ALERT_WEBHOOK_URL 不是合法 URL';
  }

  // telegram 的 chat_id：优先 ALERT_TELEGRAM_CHAT_ID，其次 URL 的 ?chat_id=。
  const telegramChatId = str(env.ALERT_TELEGRAM_CHAT_ID) || (parsed?.searchParams.get('chat_id')?.trim() ?? '');
  if (!issue && webhookKind === 'telegram' && !telegramChatId) {
    issue = 'ALERT_WEBHOOK_KIND=telegram 需要 ALERT_TELEGRAM_CHAT_ID 或 URL 里的 chat_id';
  }

  return {
    enabled: issue === null,
    webhookUrl,
    webhookKind,
    telegramChatId,
    issue,
  };
}

/**
 * 检查 LLM 配置是否齐全。返回缺失项的说明；齐全时返回 null。
 *
 * 为什么单独拆出来（issue #16）：线上 `fcloud-llm` Secret 由用户自己创建（见 k8s/README.md），
 * 还没建时 worker 必须**启动成功但不领任务**——直接抛错会让 Pod CrashLoop，
 * k8s 反复重启也解决不了缺 Secret 的问题；而连接串齐全说明部署本身是对的。
 * 由 main.ts 每分钟打一行提示。
 *
 * 假模型（issue #41）不访问网络，所以不需要 baseUrl / apiKey；
 * 但「LLM_PROVIDER=fake 却不在 test 环境」是配置错误，要直接报出来（不是当成缺 key 静默等待）。
 */
export function checkLlmConfig(env: NodeJS.ProcessEnv = process.env): string | null {
  if ((env.LLM_PROVIDER ?? '').trim() === 'fake') {
    return isFakeProviderEnabled(env)
      ? null
      : `LLM_PROVIDER=fake 只能在 NODE_ENV=test 下使用（当前 NODE_ENV=${(env.NODE_ENV ?? '').trim() || '未设置'}）`;
  }
  const missing: string[] = [];
  if (!str(env.LLM_BASE_URL)) missing.push('LLM_BASE_URL');
  if (!str(env.LLM_API_KEY)) missing.push('LLM_API_KEY');
  return missing.length === 0 ? null : `缺少大模型配置：${missing.join(' / ')}`;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  // LLM 配置不在这里判（见 checkLlmConfig）。数据库 / 队列 / S3 连接串缺失是部署错误，
  // 照旧直接抛错——没有它们 worker 寸步难行。
  const baseUrl = str(env.LLM_BASE_URL);
  const apiKey = str(env.LLM_API_KEY);
  const model = str(env.LLM_MODEL) || 'deepseek-v4.1-flash-eco';
  // provider 在这里解析（issue #41）：LLM_PROVIDER 拼错、或 fake 用在非 test 环境，
  // 都当成**配置错误**直接抛，由 main.ts 打一行说明后 exit(2)。
  // 不能静默回退真实模型：测试会花 token，而且假模型没生效时 e2e 断言全错。
  const provider = resolveLlmProvider(env, model);
  const mysqlUrl = str(env.MYSQL_URL);
  if (!mysqlUrl) throw new Error('缺少 MYSQL_URL');
  const redisUrl = str(env.REDIS_URL);
  if (!redisUrl) throw new Error('缺少 REDIS_URL');
  const amqpUrl = str(env.AMQP_URL);
  if (!amqpUrl) throw new Error('缺少 AMQP_URL');
  const s3Endpoint = str(env.S3_ENDPOINT);
  if (!s3Endpoint) throw new Error('缺少 S3_ENDPOINT');
  const accessKey = str(env.S3_ACCESS_KEY);
  const secretKey = str(env.S3_SECRET_KEY);
  if (!accessKey || !secretKey) throw new Error('缺少 S3_ACCESS_KEY / S3_SECRET_KEY');

  return {
    llm: {
      baseUrl,
      apiKey,
      model,
      maxOutputTokens: num(env.LLM_MAX_OUTPUT_TOKENS, 32768), // 思考模型推理就要上万 token，8192 会整段被推理吃光
      // 3.16 任务的思考强度（LLM_REASONING_EFFORT，默认 medium）；off = 用模型默认
      reasoningEffort: parseReasoningEffort(env.LLM_REASONING_EFFORT, 'medium'),
      provider,
      // 3.5.0 模型调用排队：总名额 = 套餐并发上限；0 = 关闭（本地 / 测试默认）。
      concurrencyTotal: num(env.LLM_CONCURRENCY_TOTAL, 0),
      concurrencyReservedInteractive: num(env.LLM_CONCURRENCY_RESERVED_INTERACTIVE, 1),
      releaseHoldMs: num(env.LLM_RELEASE_HOLD_MS, 0),
    },
    agent: {
      maxTurns: num(env.WORKER_MAX_TURNS, 60),
      maxTokens: num(env.WORKER_MAX_TOKENS, 1_000_000),
      maxDurationMs: numAllowZero(env.WORKER_MAX_DURATION_MS, 15 * 60_000),
      rescueMs: numAllowZero(env.WORKER_RESCUE_MS, 4 * 60_000),
    },
    context: {
      contextWindow: num(env.LLM_CONTEXT_WINDOW, 200_000),
    },
    sandbox: {
      driver: env.SANDBOX_DRIVER ?? 'docker',
      image: str(env.SANDBOX_IMAGE) || 'node:22-debian-bookworm',
      user: str(env.SANDBOX_USER) || 'node',
      maxContainers: num(env.SANDBOX_MAX_CONTAINERS, 4),
      staleMs: num(env.SANDBOX_STALE_MS, 30 * 60_000),
      namePrefix: str(env.SANDBOX_NAME_PREFIX) || 'fcloud-sandbox',
    },
    mysql: { url: mysqlUrl },
    redis: { url: redisUrl },
    amqp: { url: amqpUrl },
    s3: {
      endpoint: s3Endpoint,
      accessKey,
      secretKey,
      region: str(env.S3_REGION) || 'us-east-1',
    },
    queue: {
      // issue #109：与沙箱上限对齐（1500m / 500m = 3 个普通沙箱）。
      // 改这个值时一起改 k8s/20-app-config.yaml 的 WORKER_PREFETCH。
      prefetch: num(env.WORKER_PREFETCH, 3),
      /** 全站每日 token 总闸（超了暂停领任务，这是 #77 之前就有的行为）。 */
      dailyTokenBudget: num(env.DAILY_TOKEN_BUDGET, 1_000_000_000),
      /** 单个用户每日额度（issue #77）：超额只拒这个用户的任务，不暂停消费者、不拖累别人。 */
      dailyTokenBudgetPerUser: num(env.DAILY_TOKEN_BUDGET_PER_USER, 300_000_000),
      budgetCheckIntervalMs: num(env.TOKEN_BUDGET_CHECK_MS, 60_000),
      /** 容量不足时的重试节奏与上限（issue #109）。 */
      capacity: {
        retryBaseMs: num(env.WORKER_CAPACITY_RETRY_BASE_MS, 5_000),
        retryMaxMs: num(env.WORKER_CAPACITY_RETRY_MAX_MS, 30_000),
        maxWaitMs: num(env.WORKER_CAPACITY_MAX_WAIT_MS, 30 * 60_000),
      },
    },
    filesBaseUrl: str(env.FILES_BASE_URL).replace(/\/+$/, '') || 'http://127.0.0.1:8088/p',
    // 360 兜底默认关闭；只认显式 true，避免配置里写 1/yes 就静默打开第三方抓取。
    webSearch: {
      thirdPartyFallback: str(env.WEB_SEARCH_360).toLowerCase() === 'true',
      totalTimeoutMs: num(env.WEB_SEARCH_TOTAL_TIMEOUT_MS, 40_000),
    },
    shutdownGraceMs: num(env.WORKER_SHUTDOWN_GRACE_MS, 5 * 60_000),
    /**
     * 重活令牌（沙箱只在重活时占 CPU 份额）。
     *
     * **默认关闭**（`HEAVY_TOKEN_ENABLED` 不设 = false）：不打开时 lifecycle 完全不建闸门，
     * 线上行为与接入前一字不差。开关与份额都留给后续任务验证后再调。
     */
    heavyTokens: {
      enabled: str(env.HEAVY_TOKEN_ENABLED).toLowerCase() === 'true',
      total: num(env.HEAVY_TOKENS_TOTAL, 3),
      weights: {
        verify_browser: num(env.HEAVY_WEIGHT_VERIFY_BROWSER, 1),
        verify_document: num(env.HEAVY_WEIGHT_VERIFY_DOCUMENT, 1),
        render_video: num(env.HEAVY_WEIGHT_RENDER_VIDEO, 3),
        // 削峰（3.2）：执行前就能认出来的两类重活
        preview_video: num(env.HEAVY_WEIGHT_PREVIEW_VIDEO, 3),
        exec_build: num(env.HEAVY_WEIGHT_EXEC_BUILD, 1),
      },
      leaseMs: num(env.HEAVY_LEASE_MS, 60_000),
      heartbeatMs: num(env.HEAVY_HEARTBEAT_MS, 20_000),
      /**
       * 2026-12：排队总上限（毫秒）。**超限就抛 HeavyBusyError，不放行**。
       *
       * 以前叫 acquireTimeoutMs，那时候超限是「返回 null、照旧执行」—— 那是闸门的后门，已删除。
       * 取 10 分钟：单轮任务时长上限是 15 分钟，排队 10 分钟后还剩约 5 分钟真干活；
       * 再久就宁可存检查点重排一次，比「卡在排队里把预算耗光」划算。
       */
      acquireTimeoutMs: num(env.HEAVY_MAX_QUEUE_MS, 10 * 60_000),
      pollMs: num(env.HEAVY_POLL_MS, 250),
      queueAliveMs: num(env.HEAVY_QUEUE_ALIVE_MS, 30_000),
    },
    /**
     * 2026-12（漏洞 3）：重活令牌持有过久的告警阈值（毫秒）。
     *
     * 依据：一个重活正常最长的就是视频渲染 10 分钟上限，15 分钟还在续约 → 基本就是卡住了。
     * 它占着内存名额，其他任务只能排队；告警会带 taskId / kind / 已占时长。
     */
    heavyHoldAlertMs: num(env.HEAVY_HOLD_ALERT_MS, 15 * 60_000),
    /**
     * 2026-12（漏洞 4）：worker 心跳（reap 靠它判断「我建的沙箱主人还活着吗」）。
     * 心跳键 TTL 60 秒（3 个周期，容忍两次丢包）；owner 心跳消失超过 2 分钟才回收它的沙箱。
     */
    workerHeartbeatMs: num(env.WORKER_HEARTBEAT_MS, 20_000),
    workerOwnerGoneMs: num(env.WORKER_OWNER_GONE_MS, 2 * 60_000),
    alerts: parseAlertConfig(env),
  };
}
