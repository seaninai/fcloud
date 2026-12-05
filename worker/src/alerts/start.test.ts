import { describe, expect, it, vi } from 'vitest';
import { startAlertsFromConfig } from './start.js';
import { SandboxFailureTracker } from './sandbox-failures.js';
import type { AlertConfig } from './types.js';

const config = (over: Partial<AlertConfig> = {}): AlertConfig => ({
  enabled: true,
  webhookUrl: 'http://127.0.0.1/hook',
  webhookKind: 'generic',
  telegramChatId: '',
  issue: null,
  ...over,
});

const makeDeps = () => {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const redis = {
    raw: {
      set: vi.fn(async () => 'OK' as const),
      del: vi.fn(async () => 1),
    },
  };
  const db = {
    getAlertTaskStats: vi.fn(async () => ({ failed: 0, done: 0 })),
    getStaleQueuedTasks: vi.fn(async () => []),
  };
  return { db, redis, failures: new SandboxFailureTracker(), logger };
};

describe('告警启动接线', () => {
  it('URL 为空：返回 null，且不会尝试连接 K8s', () => {
    const deps = makeDeps();
    const loop = startAlertsFromConfig(
      { alerts: config({ enabled: false, webhookUrl: '' }), sandbox: { driver: 'k8s' } },
      { ...deps, env: {} },
    );
    expect(loop).toBeNull();
    expect(deps.logger.info).toHaveBeenCalledWith('告警未启用（ALERT_WEBHOOK_URL 为空）');
    expect(deps.logger.warn).not.toHaveBeenCalled();
    // 零调用：不查库、不写 Redis（URL 为空时连 engine 都不建）
    expect(deps.db.getAlertTaskStats).not.toHaveBeenCalled();
    expect(deps.db.getStaleQueuedTasks).not.toHaveBeenCalled();
    expect(deps.redis.raw.set).not.toHaveBeenCalled();
    expect(deps.redis.raw.del).not.toHaveBeenCalled();
  });

  it('配置非法：返回 null，并打一条不含 URL 的禁用原因', () => {
    const deps = makeDeps();
    const loop = startAlertsFromConfig(
      {
        alerts: config({ enabled: false, webhookUrl: 'http://x/hook?token=SECRET', issue: 'ALERT_WEBHOOK_KIND=bad 非法' }),
        sandbox: { driver: 'k8s' },
      },
      { ...deps, env: {} },
    );
    expect(loop).toBeNull();
    const warning = String(deps.logger.warn.mock.calls[0]?.[0]);
    expect(warning).toContain('告警已禁用');
    expect(warning).not.toContain('SECRET');
  });

  it('本地 docker 驱动：只跑任务类规则，仍会启动循环', () => {
    const deps = makeDeps();
    const loop = startAlertsFromConfig(
      { alerts: config(), sandbox: { driver: 'docker' } },
      { ...deps, env: {} },
    );
    expect(loop).not.toBeNull();
    expect(String(deps.logger.info.mock.calls.map((c) => c[0]).join('\n'))).toContain('告警已启用');
    expect(String(deps.logger.info.mock.calls.map((c) => c[0]).join('\n'))).toContain('K8s 规则未启用');
    loop?.stop();
  });

  it('k8s 驱动但本地没有集群凭证：告警循环仍启动，K8s 规则跳过并 warn', () => {
    const deps = makeDeps();
    const loop = startAlertsFromConfig(
      { alerts: config(), sandbox: { driver: 'k8s' } },
      { ...deps, env: {} },
    );
    expect(loop).not.toBeNull();
    expect(String(deps.logger.warn.mock.calls[0]?.[0])).toContain('K8s 规则不可用');
    expect(String(deps.logger.info.mock.calls.map((c) => c[0]).join('\n'))).toContain('告警已启用');
    loop?.stop();
  });
});
