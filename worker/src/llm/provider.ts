// LLM provider 选择（issue #41）。
//
// 为什么单独一层：端到端测试需要一个**确定**的模型（脚本化假模型），
// 但它绝不能在生产里被误开——那会让用户任务凭空「成功」，产物是测试 HTML。
// 所以判定条件写成白名单：只有 NODE_ENV=test **且** LLM_PROVIDER=fake 才允许，
// 其他任何组合（包括 NODE_ENV 未设置、NODE_ENV=production、LLM_PROVIDER 拼错）都拒绝启动，
// 而不是静默回退到真实模型或默认开到假模型。
export const FAKE_MODEL = 'fake-scripted';

/** 假模型每轮的人工延迟（毫秒）默认值：让「运行中」在浏览器里可观测。 */
export const FAKE_DEFAULT_DELAY_MS = 250;

export type LlmProviderKind = 'openai' | 'fake';

export interface LlmProvider {
  kind: LlmProviderKind;
  /** 日志与 /readyz 展示用的模型名。 */
  model: string;
  /** 假模型每轮延迟（毫秒），仅 kind=fake 时有效。 */
  fakeDelayMs?: number;
}

/**
 * 解析 LLM_PROVIDER。
 * - 未设置 → openai（线上与普通本地开发的默认）
 * - `fake` → 只有 NODE_ENV=test 才允许
 * - 其他值 → 抛错（拼错时不能悄悄用真实模型，测试会花 token 而且断言全错）
 */
export function resolveLlmProvider(env: NodeJS.ProcessEnv = process.env, model = ''): LlmProvider {
  const raw = (env.LLM_PROVIDER ?? '').trim();
  if (raw === '') return { kind: 'openai', model };
  if (raw !== 'fake') {
    throw new Error(`未知的 LLM_PROVIDER=${raw}（可选：留空（真实模型）| fake（仅测试））`);
  }

  const nodeEnv = (env.NODE_ENV ?? '').trim();
  if (nodeEnv !== 'test') {
    throw new Error(
      `LLM_PROVIDER=fake 只能在 NODE_ENV=test 下使用（当前 NODE_ENV=${nodeEnv || '未设置'}）；` +
      '生产环境必须调用真实模型。',
    );
  }

  const delayMs = readDelay(env.FAKE_LLM_DELAY_MS);
  return { kind: 'fake', model: FAKE_MODEL, fakeDelayMs: delayMs };
}

/** 假模型是否已启用（配置校验用：假模型不需要 LLM_BASE_URL / LLM_API_KEY）。 */
export function isFakeProviderEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.LLM_PROVIDER ?? '').trim() === 'fake' && (env.NODE_ENV ?? '').trim() === 'test';
}

function readDelay(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return FAKE_DEFAULT_DELAY_MS;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 10_000) {
    throw new Error(`FAKE_LLM_DELAY_MS 必须是 0 到 10000 之间的数字（当前 ${value}）`);
  }
  return Math.trunc(n);
}
