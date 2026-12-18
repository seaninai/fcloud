import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MISSING_LLM_CONFIG_INTERVAL_MS, REAP_MAX_INTERVAL_MS, reapIntervalFromConfig, shouldConsumeAfterReconnect, startInMode, startMissingLlmConfigReporter } from './startup.js';
import { checkLlmConfig } from './config.js';

describe('reapIntervalFromConfig（遗留沙箱回收周期）', () => {
  it('默认配置（心跳 20s / 失主 2min）→ 20 秒扫一次（不再是 15 分钟）', () => {
    expect(reapIntervalFromConfig({ workerHeartbeatMs: 20_000, workerOwnerGoneMs: 120_000 })).toBe(20_000);
  });

  it('心跳配置大了也不能超过 30 秒上限', () => {
    expect(reapIntervalFromConfig({ workerHeartbeatMs: 120_000, workerOwnerGoneMs: 600_000 })).toBe(REAP_MAX_INTERVAL_MS);
  });

  it('失主阈值比分心跳还小时取它（扫得比阈值慢等于多一个中间状态）', () => {
    expect(reapIntervalFromConfig({ workerHeartbeatMs: 20_000, workerOwnerGoneMs: 5_000 })).toBe(5_000);
  });

  it('非法值 / 缺值不参与（否则会变成忙循环或永不扫描）', () => {
    expect(reapIntervalFromConfig({})).toBe(REAP_MAX_INTERVAL_MS);
    expect(reapIntervalFromConfig({ workerHeartbeatMs: 0, workerOwnerGoneMs: -1 })).toBe(REAP_MAX_INTERVAL_MS);
    expect(reapIntervalFromConfig({ workerHeartbeatMs: Number.NaN, workerOwnerGoneMs: Number.POSITIVE_INFINITY })).toBe(REAP_MAX_INTERVAL_MS);
  });

  it('下限 1 秒（防配成 0 变成忙循环）', () => {
    expect(reapIntervalFromConfig({ workerHeartbeatMs: 100, workerOwnerGoneMs: 200 })).toBe(1_000);
  });
});

describe('checkLlmConfig', () => {
  it('两项都缺时同时列出', () => {
    expect(checkLlmConfig({})).toMatch(/LLM_BASE_URL.*LLM_API_KEY/);
  });

  it('只缺一项时只列那一项', () => {
    expect(checkLlmConfig({ LLM_BASE_URL: 'https://gw/v1' })).toBe('缺少大模型配置：LLM_API_KEY');
    expect(checkLlmConfig({ LLM_API_KEY: 'k' })).toBe('缺少大模型配置：LLM_BASE_URL');
  });

  it('齐全时返回 null', () => {
    expect(checkLlmConfig({ LLM_BASE_URL: 'https://gw/v1', LLM_API_KEY: 'k' })).toBeNull();
  });

  it('空白字符串按缺失处理', () => {
    expect(checkLlmConfig({ LLM_BASE_URL: '  ', LLM_API_KEY: 'k' })).toMatch(/LLM_BASE_URL/);
  });
});

describe('startMissingLlmConfigReporter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('立即提示一次，之后每分钟提示一次，提示内容带缺失项', () => {
    const lines: string[] = [];
    const stop = startMissingLlmConfigReporter('缺少大模型配置：LLM_API_KEY', (m) => lines.push(m));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('LLM_API_KEY');

    vi.advanceTimersByTime(MISSING_LLM_CONFIG_INTERVAL_MS - 1);
    expect(lines).toHaveLength(1);

    vi.advanceTimersByTime(1);
    expect(lines).toHaveLength(2);

    vi.advanceTimersByTime(MISSING_LLM_CONFIG_INTERVAL_MS);
    expect(lines).toHaveLength(3);
    stop();
  });

  it('停止后不再提示', () => {
    const lines: string[] = [];
    const stop = startMissingLlmConfigReporter('缺少大模型配置：LLM_API_KEY', (m) => lines.push(m));
    stop();
    vi.advanceTimersByTime(MISSING_LLM_CONFIG_INTERVAL_MS * 5);
    expect(lines).toHaveLength(1);
  });

  it('永远不会退出进程（不碰 process.exit）', () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const stop = startMissingLlmConfigReporter('缺少大模型配置：LLM_API_KEY', () => {});
    vi.advanceTimersByTime(MISSING_LLM_CONFIG_INTERVAL_MS * 10);
    expect(exit).not.toHaveBeenCalled();
    stop();
    exit.mockRestore();
  });

  // 别指望 MySQL / Redis 的连接句柄把进程撑住：空闲断开后就没东西撑着事件循环了。
  it('定时器不 unref：它是这个模式里唯一保证进程存活的东西', () => {
    const unref = vi.fn();
    const fake = { unref } as unknown as ReturnType<typeof setInterval>;
    const spy = vi.spyOn(globalThis, 'setInterval').mockReturnValue(fake);
    const stop = startMissingLlmConfigReporter('缺少大模型配置：LLM_API_KEY', () => {});
    expect(spy).toHaveBeenCalled();
    expect(unref).not.toHaveBeenCalled();
    stop();
    spy.mockRestore();
  });
});

describe('startInMode（issue #16 的核心要求：缺 LLM key 时不领任务）', () => {
  it('缺配置 → 不调用 startConsuming，只装提示，返回 waiting-for-llm', async () => {
    const consume = vi.fn(async () => {});
    const onMissing = vi.fn();
    const mode = await startInMode({
      llmIssue: '缺少大模型配置：LLM_API_KEY',
      startConsuming: consume,
      onMissingConfig: onMissing,
    });
    expect(mode).toBe('waiting-for-llm');
    expect(consume).not.toHaveBeenCalled();
    expect(onMissing).toHaveBeenCalledWith('缺少大模型配置：LLM_API_KEY');
  });

  it('配置齐全 → 调用 startConsuming，返回 consuming', async () => {
    const consume = vi.fn(async () => {});
    const onMissing = vi.fn();
    const mode = await startInMode({ llmIssue: null, startConsuming: consume, onMissingConfig: onMissing });
    expect(mode).toBe('consuming');
    expect(consume).toHaveBeenCalledTimes(1);
    expect(onMissing).not.toHaveBeenCalled();
  });
});

describe('shouldConsumeAfterReconnect（重连不能绕过「不领任务」）', () => {
  const base = { stopping: false, paused: false, waitingForLlm: false };

  it('正常状态才重新领任务', () => {
    expect(shouldConsumeAfterReconnect(base)).toBe(true);
  });

  // 复审 B1：这是 issue #16 的核心不变式。broker 一次抖动就会重连，
  // 放行就会拿空 baseUrl/apiKey 领任务，任务必然失败、白烧 3 次 attempt。
  it('缺大模型配置时不领（哪怕连接刚恢复）', () => {
    expect(shouldConsumeAfterReconnect({ ...base, waitingForLlm: true })).toBe(false);
  });

  it('预算暂停时不领', () => {
    expect(shouldConsumeAfterReconnect({ ...base, paused: true })).toBe(false);
  });

  it('正在退出时不领', () => {
    expect(shouldConsumeAfterReconnect({ ...base, stopping: true })).toBe(false);
  });
});
