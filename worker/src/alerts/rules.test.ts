import { describe, expect, it } from 'vitest';
import { ALERT_DEDUPE_SECONDS, BACKUP_STALE_MS, OOM_LOOKBACK_MS, SANDBOX_FAILURE_WINDOW_MS } from './constants.js';
import {
  evaluateBackup,
  evaluateDisk,
  evaluateFailureRate,
  evaluateHeavyHold,
  evaluateLlmBreaker,
  evaluateQueueBacklog,
  evaluateSandbox,
  type BackupSnapshot,
} from './rules.js';

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const isoAgo = (ms: number): string => new Date(NOW - ms).toISOString();

describe('规则 a：任务失败率', () => {
  it('3 failed / 7 done（30.0%）触发，消息含数字与阈值', () => {
    const alert = evaluateFailureRate({ failed: 3, done: 7 });
    expect(alert).not.toBeNull();
    expect(alert?.kind).toBe('failure_rate');
    expect(alert?.text).toContain('最近 30 分钟');
    expect(alert?.text).toContain('失败 3 / 完成 10');
    expect(alert?.text).toContain('30.0%');
    expect(alert?.text).toContain('≥30%');
  });

  it('3 failed / 8 done（27.3%）不触发', () => {
    expect(evaluateFailureRate({ failed: 3, done: 8 })).toBeNull();
  });

  it('失败数不足 3 不触发（2 failed / 1 done）', () => {
    expect(evaluateFailureRate({ failed: 2, done: 1 })).toBeNull();
  });

  it('0 分母 / 0 失败不触发', () => {
    expect(evaluateFailureRate({ failed: 0, done: 0 })).toBeNull();
  });

  it('3 failed / 0 done（100%）触发', () => {
    expect(evaluateFailureRate({ failed: 3, done: 0 })).not.toBeNull();
  });
});

describe('规则 b：排队过久', () => {
  it('20 分 01 秒触发，消息含类型与最久时长', () => {
    const alert = evaluateQueueBacklog([{ type: 'site', count: 2, oldestMinutes: 20.01 }]);
    expect(alert).not.toBeNull();
    expect(alert?.kind).toBe('queue_stuck');
    expect(alert?.text).toContain('2 个任务排队超过 20 分钟');
    expect(alert?.text).toContain('建站 2 个');
    expect(alert?.text).toContain('20 分钟');
  });

  it('20 分整不触发（超过 20 分钟才告警）', () => {
    expect(evaluateQueueBacklog([{ type: 'site', count: 1, oldestMinutes: 20 }])).toBeNull();
  });

  it('多类型分组，未知类型原样显示', () => {
    const alert = evaluateQueueBacklog([
      { type: 'site', count: 3, oldestMinutes: 25 },
      { type: 'video', count: 1, oldestMinutes: 22 },
      { type: 'future', count: 1, oldestMinutes: 21 },
    ]);
    expect(alert?.text).toContain('建站 3 个');
    expect(alert?.text).toContain('视频 1 个');
    expect(alert?.text).toContain('future 1 个');
    expect(alert?.text).toContain('最久 25 分钟');
  });

  it('非正数 / 空分组不触发', () => {
    expect(evaluateQueueBacklog([])).toBeNull();
    expect(evaluateQueueBacklog([{ type: 'site', count: 0, oldestMinutes: 90 }])).toBeNull();
  });
});

describe('规则 c：沙箱异常（OOM / 建沙箱连续失败）', () => {
  const noFailures = { consecutive: 0, lastError: null, lastAt: null };

  it('不变量：OOM 回看窗口必须小于 30 分钟去重窗口', () => {
    // 否则同一个旧 OOM 会在去重过期后再次命中，形成每 30 分钟一次的重复告警。
    expect(OOM_LOOKBACK_MS).toBeLessThan(ALERT_DEDUPE_SECONDS * 1000);
  });

  it('15 分钟内的 OOMKilled 触发，消息含 Pod 与任务', () => {
    const alert = evaluateSandbox(
      {
        oom: [{ pod: 'sbx-task1', taskId: 'task1', finishedAt: isoAgo(60_000), source: 'pod' }],
        failures: noFailures,
      },
      NOW,
    );
    expect(alert).not.toBeNull();
    expect(alert?.kind).toBe('sandbox');
    expect(alert?.text).toContain('OOMKilled');
    expect(alert?.text).toContain('sbx-task1');
    expect(alert?.text).toContain('task1');
  });

  it('超过 15 分钟窗口的 OOM 不触发（避免每 30 分钟重复告警）', () => {
    const alert = evaluateSandbox(
      {
        oom: [
          {
            pod: 'sbx-old',
            taskId: null,
            finishedAt: isoAgo(OOM_LOOKBACK_MS + 1),
            source: 'pod',
          },
        ],
        failures: noFailures,
      },
      NOW,
    );
    expect(alert).toBeNull();
  });

  it('同一 Pod 的多条 OOM 记录只算一个', () => {
    const alert = evaluateSandbox(
      {
        oom: [
          { pod: 'sbx-same', taskId: null, finishedAt: isoAgo(60_000), source: 'pod' },
          { pod: 'sbx-same', taskId: null, finishedAt: isoAgo(120_000), source: 'event' },
        ],
        failures: noFailures,
      },
      NOW,
    );
    expect(alert?.text).toContain('1 个沙箱 Pod');
  });

  it('建沙箱连续失败 3 次（10 分钟内）触发；2 次不触发', () => {
    const base = { lastError: 'K8s API 500', lastAt: isoAgo(60_000) };
    expect(evaluateSandbox({ oom: [], failures: { ...base, consecutive: 2 } }, NOW)).toBeNull();
    const alert = evaluateSandbox({ oom: [], failures: { ...base, consecutive: 3 } }, NOW);
    expect(alert?.text).toContain('连续失败 3 次');
    expect(alert?.text).toContain('K8s API 500');
  });

  it('失败跨度超过 10 分钟不触发', () => {
    const alert = evaluateSandbox(
      {
        oom: [],
        failures: { consecutive: 3, lastError: 'x', lastAt: isoAgo(SANDBOX_FAILURE_WINDOW_MS + 1) },
      },
      NOW,
    );
    expect(alert).toBeNull();
  });

  it('OOM 与建沙箱失败同时命中只产出一条（同一类）', () => {
    const alert = evaluateSandbox(
      {
        oom: [{ pod: 'sbx-a', taskId: null, finishedAt: isoAgo(60_000), source: 'pod' }],
        failures: { consecutive: 3, lastError: 'boom', lastAt: isoAgo(60_000) },
      },
      NOW,
    );
    expect(alert?.text).toContain('OOMKilled');
    expect(alert?.text).toContain('连续失败 3 次');
    expect(alert?.text.match(/【fcloud 告警】/g)).toHaveLength(1);
  });
});

describe('规则 d：MySQL 备份', () => {
  const job = (
    over: Partial<BackupSnapshot['jobs'][number]> & { name: string },
  ): BackupSnapshot['jobs'][number] => ({
    createdAt: isoAgo(3_600_000),
    failed: false,
    complete: true,
    completionTime: isoAgo(3_000_000),
    message: null,
    ...over,
  });
  const cron = (over: Partial<NonNullable<BackupSnapshot['cronJob']>> = {}) => ({
    name: 'mysql-backup',
    createdAt: isoAgo(365 * 24 * 3_600_000),
    lastSuccessfulTime: isoAgo(3_600_000),
    ...over,
  });

  it('最近一次终态 Job 失败触发', () => {
    const alert = evaluateBackup(
      {
        cronJob: cron(),
        jobs: [
          job({ name: 'mysql-backup-2', failed: true, complete: false, message: 'dump 失败' }),
          job({ name: 'mysql-backup-1' }),
        ],
      },
      NOW,
    );
    expect(alert?.kind).toBe('backup');
    expect(alert?.text).toContain('mysql-backup-2');
    expect(alert?.text).toContain('dump 失败');
  });

  it('最近一次 Job 成功不触发', () => {
    const alert = evaluateBackup(
      { cronJob: cron(), jobs: [job({ name: 'mysql-backup-2' }), job({ name: 'mysql-backup-1', failed: true, complete: false })] },
      NOW,
    );
    expect(alert).toBeNull();
  });

  it('最近一次失败 + 27 小时无成功合并成一条', () => {
    const alert = evaluateBackup(
      {
        cronJob: cron({ lastSuccessfulTime: isoAgo(27 * 3_600_000) }),
        jobs: [job({ name: 'mysql-backup-2', failed: true, complete: false })],
      },
      NOW,
    );
    expect(alert?.text).toContain('mysql-backup-2');
    expect(alert?.text).toContain('27.0 小时');
    expect(alert?.text.match(/【fcloud 告警】/g)).toHaveLength(1);
  });

  it('25 小时没有成功不触发；26 小时整不触发；26 小时零 1 秒触发', () => {
    const at = (ms: number) =>
      evaluateBackup({ cronJob: cron({ lastSuccessfulTime: isoAgo(ms) }), jobs: [] }, NOW);
    expect(at(25 * 3_600_000)).toBeNull();
    expect(at(BACKUP_STALE_MS)).toBeNull();
    expect(at(BACKUP_STALE_MS + 1_000)).not.toBeNull();
  });

  it('从未成功：按 CronJob 创建时间算，25 小时不触发、27 小时触发', () => {
    const never = (createdMs: number) =>
      evaluateBackup(
        { cronJob: cron({ createdAt: isoAgo(createdMs), lastSuccessfulTime: null }), jobs: [] },
        NOW,
      );
    expect(never(25 * 3_600_000)).toBeNull();
    const alert = never(27 * 3_600_000);
    expect(alert?.text).toContain('从未成功');
    expect(alert?.text).toContain('27.0 小时');
  });

  it('Job 还在跑（既没 Complete 也没 Failed）不触发', () => {
    expect(evaluateBackup({ cronJob: cron(), jobs: [] }, NOW)).toBeNull();
    expect(
      evaluateBackup(
        {
          cronJob: cron(),
          jobs: [
            {
              name: 'mysql-backup-running',
              createdAt: isoAgo(60_000),
              failed: false,
              complete: false,
              completionTime: null,
              message: null,
            },
          ],
        },
        NOW,
      ),
    ).toBeNull();
  });

  it('CronJob 读不到（null）且没有 Job 历史：不误报「从未成功」', () => {
    expect(evaluateBackup({ cronJob: null, jobs: [] }, NOW)).toBeNull();
  });
});

describe('规则 e：磁盘', () => {
  it('85.0% 触发；84.99% 不触发', () => {
    expect(evaluateDisk([{ volume: 'mysql', usedPercent: 0.85 }])?.text).toContain('85.0%');
    expect(evaluateDisk([{ volume: 'mysql', usedPercent: 0.8499 }])).toBeNull();
  });

  it('多个卷里有一个超阈值就告警；另一个未知不影响', () => {
    const alert = evaluateDisk([
      { volume: 'mysql', usedPercent: 0.86 },
      { volume: 'objstore', usedPercent: Number.NaN },
    ]);
    expect(alert?.text).toContain('mysql 86.0%');
  });

  it('null / 空 / total=0（NaN）都不告警', () => {
    expect(evaluateDisk(null)).toBeNull();
    expect(evaluateDisk([])).toBeNull();
    expect(evaluateDisk([{ volume: 'mysql', usedPercent: Number.NaN }])).toBeNull();
  });
});

describe('规则 f：模型熔断（3.15.9）', () => {
  it('没有熔断 → 不告警', () => {
    expect(evaluateLlmBreaker(null)).toBeNull();
  });
  it('熔断中：说明原因、剩余冷却、恢复方式', () => {
    const alert = evaluateLlmBreaker({ state: 'open', trip: { reason: 'quota', detail: 'x', at: 0 }, openForMs: 120_000, trips: 2 });
    expect(alert?.kind).toBe('llm');
    expect(alert?.text).toContain('额度');
    expect(alert?.text).toContain('2 分钟');
    expect(alert?.text).toContain('第 2 次');
    expect(alert?.text).toContain('自动恢复');
  });
  it('半开：鉴权原因', () => {
    const alert = evaluateLlmBreaker({ state: 'half-open', trip: { reason: 'auth', detail: 'x', at: 0 }, openForMs: 0, trips: 1 });
    expect(alert?.text).toContain('API Key');
    expect(alert?.text).toContain('半开');
  });
});

describe('规则 g：重活令牌持有过久（2026-12 漏洞 3）', () => {
  it('超过阈值（15 分钟）→ 告警，带 taskId / kind / 已占时长', () => {
    const msg = evaluateHeavyHold([
      { id: 'h1', kind: 'render_video', heldMs: 20 * 60_000, taskId: 'task-abc' },
    ]);
    expect(msg).not.toBeNull();
    expect(msg!.kind).toBe('heavy');
    expect(msg!.text).toContain('render_video');
    expect(msg!.text).toContain('task-abc');
    expect(msg!.text).toContain('20 分钟');
  });

  it('刚好不到阈值 → 不告警', () => {
    expect(evaluateHeavyHold([{ id: 'h2', kind: 'verify_browser', heldMs: 14 * 60_000 }])).toBeNull();
  });

  it('没有持有 / 空列表 → 不告警', () => {
    expect(evaluateHeavyHold(null)).toBeNull();
    expect(evaluateHeavyHold([])).toBeNull();
  });

  it('多个超阈值时按已占时长降序、最多显示 5 个', () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({
      id: `h${i}`, kind: 'render_video', heldMs: (16 + i) * 60_000, taskId: `t${i}`,
    }));
    const msg = evaluateHeavyHold(rows);
    expect(msg).not.toBeNull();
    // 只展示最久的 5 个（22 / 21 / 20 / 19 / 18 分钟），16、17 不出现
    expect(msg!.text).toContain('22 分钟');
    expect(msg!.text).toContain('18 分钟');
    expect(msg!.text).not.toContain('17 分钟');
    expect(msg!.text).not.toContain('16 分钟');
    // 最久的在最前面
    expect(msg!.text.indexOf('22 分钟')).toBeLessThan(msg!.text.indexOf('18 分钟'));
    // 超出部分用「共 7 个」提示
    expect(msg!.text).toContain('共 7 个');
  });
});
