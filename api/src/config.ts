import { isIP } from 'node:net';
import { parseReasoningEffort, type ReasoningEffort } from '@fcloud/shared';
import { loadEnvFile } from 'node:process';
import { parseHeavyEnabled, parseHeavyTotal } from './admin-heavy-tokens.js';

type Environment = Readonly<Record<string, string | undefined>>;
type ConnectionVariable = 'MYSQL_URL' | 'REDIS_URL' | 'AMQP_URL';

export class ConfigurationError extends Error {}

export function loadLocalEnvironment(): void {
  try {
    loadEnvFile(new URL('../../.env', import.meta.url));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new ConfigurationError('Unable to load .env.');
    }
  }
}

function connectionUrl(env: Environment, name: ConnectionVariable, protocols: string[]): URL {
  const value = env[name];
  if (!value?.trim()) {
    throw new ConfigurationError(`${name} is required.`);
  }

  try {
    const url = new URL(value);
    if (!protocols.includes(url.protocol) || !url.hostname || url.port === '0' || url.hash) {
      throw new Error('Invalid connection URL');
    }
    decodeURIComponent(url.hostname);
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    return url;
  } catch {
    throw new ConfigurationError(`${name} must be a valid ${protocols.join(' or ')} connection URL.`);
  }
}

export function parseMysqlConfig(env: Environment): { mysqlUrl: string } {
  const url = connectionUrl(env, 'MYSQL_URL', ['mysql:']);
  for (const [name, value] of url.searchParams) {
    if (name !== 'allowPublicKeyRetrieval' || !['true', 'false'].includes(value) || url.searchParams.size !== 1) {
      throw new ConfigurationError('MYSQL_URL supports only allowPublicKeyRetrieval=true or false as a query option.');
    }
  }
  try {
    const database = decodeURIComponent(url.pathname.slice(1));
    if (!database || /[\0/]/.test(database)) {
      throw new Error('Invalid database name');
    }
  } catch {
    throw new ConfigurationError('MYSQL_URL must include a database name.');
  }
  return { mysqlUrl: url.href };
}

function parseTrustProxy(setting: string | undefined): string[] {
  if (!setting?.trim()) return [];

  return setting.split(',').map((entry) => {
    const proxy = entry.trim();
    const [address = '', prefix, ...extra] = proxy.split('/');
    const family = isIP(address);
    const validPrefix = prefix === undefined || (
      /^\d+$/.test(prefix) && Number(prefix) >= 1 && Number(prefix) <= (family === 4 ? 32 : 128)
    );
    if (!family || address.includes('%') || !validPrefix || extra.length) {
      throw new ConfigurationError('TRUST_PROXY must contain comma-separated IP addresses or CIDR ranges.');
    }
    return proxy;
  });
}

export function parseRedisConfig(env: Environment): { redisUrl: string } {
  const redis = connectionUrl(env, 'REDIS_URL', ['redis:', 'rediss:']);
  if (redis.search) {
    throw new ConfigurationError('REDIS_URL must not include driver options.');
  }
  if (!/^(?:\/\d*)?$/.test(redis.pathname)) {
    throw new ConfigurationError('REDIS_URL must have a numeric database index when specified.');
  }
  return { redisUrl: redis.href };
}

/**
 * 对象存储配置（api 只用来签预签名 URL，不搬文件）。
 *
 * `publicEndpoint` 是**浏览器**访问用的地址（S3_PUBLIC_ENDPOINT）；没配时从 `FILES_BASE_URL`
 * 取 origin（本地 / 生产都已有这个地址）。如果文件访问和上传走不同域名，再显式设置 S3_PUBLIC_ENDPOINT。
 */
export interface S3Config {
  endpoint: string;
  publicEndpoint: string;
  accessKey: string;
  secretKey: string;
  region: string;
}

/** 校验 http(s) 端点；返回去掉尾部斜杠的地址。 */
function httpEndpoint(value: string, name: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Invalid protocol');
    if (!url.hostname || url.hash || url.search) throw new Error('Invalid endpoint');
    return url.href.replace(/\/+$/, '');
  } catch {
    throw new ConfigurationError(`${name} must be a valid http or https URL.`);
  }
}

/**
 * 解析 S3 配置。四项都没配 → null（上传功能关闭，端点返回 503，不会伪造成功）；
 * 只配了一部分 / 地址非法 → 直接报错（与 worker 的口径一致，部署时缺配置应当立刻发现）。
 */
export function parseS3Config(env: Environment): S3Config | null {
  const endpoint = (env.S3_ENDPOINT ?? '').trim();
  const publicEndpoint = (env.S3_PUBLIC_ENDPOINT ?? '').trim();
  const accessKey = (env.S3_ACCESS_KEY ?? '').trim();
  const secretKey = (env.S3_SECRET_KEY ?? '').trim();
  const region = (env.S3_REGION ?? '').trim() || 'us-east-1';
  if (!endpoint && !publicEndpoint && !accessKey && !secretKey) return null;
  if (!endpoint || !accessKey || !secretKey) {
    throw new ConfigurationError('S3_ENDPOINT, S3_ACCESS_KEY and S3_SECRET_KEY must be configured together.');
  }
  // 生产环境不能把集群内地址签进浏览器 URL（s3:9000 既解析不到，HTTPS 页面还会被 mixed content 拦）。
  // 优先显式 public endpoint；否则从 FILES_BASE_URL 取 origin；只有本地/e2e 缺 FILES_BASE_URL 时才回落 S3_ENDPOINT。
  const parsedEndpoint = httpEndpoint(endpoint, 'S3_ENDPOINT');
  let parsedPublic: string;
  if (publicEndpoint) {
    parsedPublic = httpEndpoint(publicEndpoint, 'S3_PUBLIC_ENDPOINT');
    // 预签名 URL 的 path 会变成 /uploads/...；显式 public endpoint 只能是 origin。
    if (new URL(parsedPublic).pathname !== '/') {
      throw new ConfigurationError('S3_PUBLIC_ENDPOINT must be an origin without a path.');
    }
  } else {
    const filesBaseUrl = (env.FILES_BASE_URL ?? '').trim();
    if (filesBaseUrl) {
      parsedPublic = new URL(httpEndpoint(filesBaseUrl, 'FILES_BASE_URL')).origin;
    } else if ((env.NODE_ENV ?? '').trim() === 'production') {
      throw new ConfigurationError('S3_PUBLIC_ENDPOINT or FILES_BASE_URL is required in production.');
    } else {
      parsedPublic = parsedEndpoint;
    }
  }
  return {
    endpoint: parsedEndpoint,
    publicEndpoint: parsedPublic,
    accessKey,
    secretKey,
    region,
  };
}

/**
 * 解析后的 api 配置（parseApiConfig 的返回类型）。
 *
 * 显式导出类型（而不是靠 ReturnType 推断）是为了让 `buildServer(config)` 有一个
 * 稳定的契约：加配置项时这里先变，漏接到路由的地方由调用方那一行直接暴露出来。
 */
export interface ApiConfig {
  mysqlUrl: string;
  redisUrl: string;
  amqpUrl: string;
  port: number;
  cookieSecure: boolean;
  trustProxy: string[];
  /** 对象存储（上传用）。null = 没配，上传端点 503。 */
  s3: S3Config | null;
  /** 模型调用排队（3.5.0）：total=0 关闭。 */
  llmConcurrency: { total: number; reservedInteractive: number; releaseHoldMs: number };
  llm: {
    baseUrl: string;
    apiKey: string;
    model: string;
    maxOutputTokens: number;
    /** 对话回合的静默超时（毫秒）：连续这么久无数据才 abort；0 = 不设。 */
    silenceTimeoutMs: number;
    /** 3.16 对话的思考强度（CHAT_REASONING_EFFORT，默认 low：对话要快）；null = 用模型默认。 */
    reasoningEffort: ReasoningEffort | null;
  };
  /** 全站每日 token 总闸。 */
  dailyTokenBudget: number;
  /** 单个用户每日 token 额度（issue #77）。 */
  dailyTokenBudgetPerUser: number;
  context: { contextWindow: number; historyBudgetRatio: number };
  /**
   * 联网搜索的第三方兜底（360 资讯/网页）。**默认关闭**：只有显式设置
   * WEB_SEARCH_360=true 才开启；合规要求严格时保持关闭，或换付费搜索 API。
   */
  webSearch: { thirdPartyFallback: boolean };
  /**
   * 重活令牌面板（与 worker 同一个 ConfigMap 注入的开关）。
   * 未启用时后台显示「未启用」，api 不会去读 Redis 里那几个 heavy:* 键。
   */
  heavyTokens: { enabled: boolean; total: number };
}

export function parseApiConfig(env: Environment): ApiConfig {
  const { mysqlUrl } = parseMysqlConfig(env);
  const { redisUrl } = parseRedisConfig(env);
  const amqp = connectionUrl(env, 'AMQP_URL', ['amqp:', 'amqps:']);
  try {
    decodeURIComponent(amqp.pathname);
  } catch {
    throw new ConfigurationError('AMQP_URL must have a valid encoded virtual host.');
  }

  const port = env.PORT ?? '8000';
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new ConfigurationError('PORT must be an integer from 1 to 65535.');
  }

  const cookieSecure = env.COOKIE_SECURE ?? 'true';
  if (cookieSecure !== 'true' && cookieSecure !== 'false') {
    throw new ConfigurationError('COOKIE_SECURE must be true or false.');
  }

  // issue #43：对话回合要调 LLM（不起沙箱）。这三项**不强制**：
  // 没配也允许启动（只影响对话回合，会返回一句「大模型配置缺失」），
  // 和 worker 那边「缺 LLM 只待命」的口径一致，不至于因为少个 Secret 整个 api 起不来。
  const llmBaseUrl = (env.LLM_BASE_URL ?? '').trim();
  const llmApiKey = (env.LLM_API_KEY ?? '').trim();
  const llmModel = (env.LLM_MODEL ?? '').trim();
  // issue #43 对话回合的输出上限。
  // 默认 16384（原来是 800，太小）：deepseek-v4.1-flash-eco 是**思考模型**，先推理再回答；
  // 线上实测 8192 时一句「帮我做一个咖啡馆网站」就把整段输出用在推理上
  // （finish_reason=length，正文和工具调用都是 0），建站任务因此全挂。
  // 复杂问题或要调 build 时，800 必然被推理吃光 → 回空。范围放到 1–65536。
  const chatMaxOutputTokens = env.CHAT_MAX_OUTPUT_TOKENS ?? '16384';
  let chatReasoningEffort: ReasoningEffort | null;
  try {
    chatReasoningEffort = parseReasoningEffort(env.CHAT_REASONING_EFFORT, 'low');
  } catch (e) {
    throw new ConfigurationError(`CHAT_REASONING_EFFORT: ${(e as Error).message}`);
  }
  if (!/^\d+$/.test(chatMaxOutputTokens) || Number(chatMaxOutputTokens) < 1 || Number(chatMaxOutputTokens) > 65536) {
    throw new ConfigurationError('CHAT_MAX_OUTPUT_TOKENS must be an integer from 1 to 65536.');
  }
  // 每日 token 上限（与 worker 同一个 key；对话回合超了也不再调模型）
  // issue #77：这是**全站总闸**，只用来防费用失控；单个用户的日常额度见 DAILY_TOKEN_BUDGET_PER_USER。
  const dailyTokenBudget = env.DAILY_TOKEN_BUDGET ?? '1000000000';
  if (!/^\d+$/.test(dailyTokenBudget) || Number(dailyTokenBudget) < 1) {
    throw new ConfigurationError('DAILY_TOKEN_BUDGET must be a positive integer.');
  }
  // issue #77：单个用户每天的 token 额度（产品要求 3 亿）。超额时 api 在提交阶段就拒绝、不建任务。
  const dailyTokenBudgetPerUser = env.DAILY_TOKEN_BUDGET_PER_USER ?? '300000000';
  if (!/^\d+$/.test(dailyTokenBudgetPerUser) || Number(dailyTokenBudgetPerUser) < 1) {
    throw new ConfigurationError('DAILY_TOKEN_BUDGET_PER_USER must be a positive integer.');
  }

  // issue #74：对话历史预算（按估算 token 裁历史）。
  // LLM_CONTEXT_WINDOW 与 worker 用同一个变量名（默认 200k）；比例默认 0.5（窗口一半）。
  const contextWindow = env.LLM_CONTEXT_WINDOW ?? '200000';
  if (!/^\d+$/.test(contextWindow) || Number(contextWindow) < 1) {
    throw new ConfigurationError('LLM_CONTEXT_WINDOW must be a positive integer.');
  }
  const historyBudgetRatio = env.CHAT_HISTORY_BUDGET_RATIO ?? '0.5';
  if (!/^\d*\.\d+|\d+$/u.test(historyBudgetRatio) || !(Number(historyBudgetRatio) > 0) || !(Number(historyBudgetRatio) <= 1)) {
    throw new ConfigurationError('CHAT_HISTORY_BUDGET_RATIO must be a number greater than 0 and at most 1.');
  }
  // 对话回合静默超时（对齐 FinalCheck）：不设总时长，只看「连续多久无任何数据」。
  // 默认 180s；0 = 关闭这个保护（不建议）。上限 1h，避免误配成天。
  const chatSilenceTimeoutMs = env.CHAT_SILENCE_TIMEOUT_MS ?? '180000';
  if (!/^\d+$/.test(chatSilenceTimeoutMs) || Number(chatSilenceTimeoutMs) > 3_600_000) {
    throw new ConfigurationError('CHAT_SILENCE_TIMEOUT_MS must be an integer from 0 to 3600000.');
  }
  // 360 兜底默认关闭：只认显式 true（与 HEAVY_TOKEN_ENABLED 同口径，'1'/'yes' 都当关）。
  const webSearch360 = env.WEB_SEARCH_360 ?? 'false';
  if (webSearch360 !== 'true' && webSearch360 !== 'false') {
    throw new ConfigurationError('WEB_SEARCH_360 must be true or false.');
  }

  return {
    mysqlUrl,
    redisUrl,
    amqpUrl: amqp.href,
    port: Number(port),
    cookieSecure: cookieSecure === 'true',
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    s3: parseS3Config(env),
    llm: {
      baseUrl: llmBaseUrl,
      apiKey: llmApiKey,
      model: llmModel,
      maxOutputTokens: Number(chatMaxOutputTokens),
      silenceTimeoutMs: Number(chatSilenceTimeoutMs),
      reasoningEffort: chatReasoningEffort,
    },
    dailyTokenBudget: Number(dailyTokenBudget),
    dailyTokenBudgetPerUser: Number(dailyTokenBudgetPerUser),
    context: { contextWindow: Number(contextWindow), historyBudgetRatio: Number(historyBudgetRatio) },
    webSearch: { thirdPartyFallback: webSearch360 === 'true' },
    // 重活令牌面板：与 worker 读同一个 HEAVY_TOKEN_ENABLED（同一个 ConfigMap 注入）。
    // 没设就是 false → 后台显示「未启用」。
    heavyTokens: { enabled: parseHeavyEnabled(env), total: parseHeavyTotal(env) },
    // 3.5.0 模型调用排队：与 worker 读同一组变量（同一个 ConfigMap），共用 Redis 上的名额池。
    llmConcurrency: {
      total: nonNegativeInt(env.LLM_CONCURRENCY_TOTAL, 0),
      reservedInteractive: nonNegativeInt(env.LLM_CONCURRENCY_RESERVED_INTERACTIVE, 1),
      releaseHoldMs: nonNegativeInt(env.LLM_RELEASE_HOLD_MS, 0),
    },
  };
}

/** 非负整数 env；没设 / 非法 → 默认值。 */
function nonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}
