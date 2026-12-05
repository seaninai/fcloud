import { describe, expect, it } from 'vitest';
import {
  formatBytes,
  formatCores,
  formatMillicores,
  formatSandbox,
  podStatusText,
  podTone,
  queueHasBacklog,
  usagePercent,
  type SystemPod,
} from './admin-system.js';

const pod = (over: Partial<SystemPod> = {}): SystemPod => ({
  name: 'api-abc',
  phase: 'Running',
  ready: true,
  restarts: 0,
  cpuMillicores: 50,
  memoryBytes: 64 * 1024 ** 2,
  ...over,
});

describe('usagePercent：用量百分比', () => {
  it('正常换算并四舍五入', () => {
    expect(usagePercent(50, 100)).toBe(50);
    expect(usagePercent(1, 3)).toBe(33);
    expect(usagePercent(1250, 4000)).toBe(31);
  });

  it('上限为 0 或负 → null（不做除零）', () => {
    expect(usagePercent(10, 0)).toBeNull();
    expect(usagePercent(10, -1)).toBeNull();
  });

  it('任一为 null → null（显示「—」而不是 0%）', () => {
    expect(usagePercent(null, 100)).toBeNull();
    expect(usagePercent(10, null)).toBeNull();
    expect(usagePercent(undefined, undefined)).toBeNull();
  });

  it('超出量程被夹到 0..100', () => {
    expect(usagePercent(200, 100)).toBe(100);
    expect(usagePercent(-5, 100)).toBe(0);
  });
});

describe('formatCores / formatMillicores', () => {
  it('整数核不带小数，小数保留一位', () => {
    expect(formatCores(4)).toBe('4');
    expect(formatCores(1.5)).toBe('1.5');
    expect(formatCores(null)).toBe('—');
  });

  it('毫核小于 1 核显示 m，大于等于 1 核显示核', () => {
    expect(formatMillicores(250)).toBe('250m');
    expect(formatMillicores(1000)).toBe('1 核');
    expect(formatMillicores(1250)).toBe('1.25 核');
    expect(formatMillicores(null)).toBe('—');
  });
});

describe('formatBytes', () => {
  it('1024 进制', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(15 * 1024 ** 2)).toBe('15 MB');
    expect(formatBytes(2 * 1024 ** 3)).toBe('2.0 GB');
  });

  it('null / 负数 → 「—」', () => {
    expect(formatBytes(null)).toBe('—');
    expect(formatBytes(-1)).toBe('—');
  });
});

describe('podTone / podStatusText：状态胶囊配色', () => {
  it('Running + ready → 绿', () => {
    expect(podTone(pod())).toBe('pill-jade');
    expect(podStatusText(pod())).toBe('运行中');
  });

  it('Running 但未就绪 → 金（还在起）', () => {
    const p = pod({ ready: false });
    expect(podTone(p)).toBe('pill-gold');
    expect(podStatusText(p)).toBe('未就绪');
  });

  it('Pending → 金', () => {
    const p = pod({ phase: 'Pending', ready: false });
    expect(podTone(p)).toBe('pill-gold');
    expect(podStatusText(p)).toBe('等待中');
  });

  it('Failed → 红', () => {
    const p = pod({ phase: 'Failed', ready: false });
    expect(podTone(p)).toBe('pill-danger');
    expect(podStatusText(p)).toBe('失败');
  });

  it('Succeeded / 未知 phase → 中性', () => {
    expect(podTone(pod({ phase: 'Succeeded' }))).toBe('pill-muted');
    expect(podTone(pod({ phase: 'Weird' }))).toBe('pill-muted');
    expect(podStatusText(pod({ phase: '' }))).toBe('未知');
  });
});

describe('queueHasBacklog：>0 才高亮', () => {
  it('有积压', () => {
    expect(queueHasBacklog({ name: 'q', messages: 1, consumers: 1 })).toBe(true);
    expect(queueHasBacklog({ name: 'q', messages: 100, consumers: 0 })).toBe(true);
  });

  it('空队列或取不到 → 不高亮', () => {
    expect(queueHasBacklog({ name: 'q', messages: 0, consumers: 1 })).toBe(false);
    expect(queueHasBacklog({ name: 'q', messages: null, consumers: null })).toBe(false);
  });
});

describe('formatSandbox：已用配额 / 上限', () => {
  it('显示已用配额，包括占用配额的 Pending Pod', () => {
    expect(formatSandbox({ running: 3, used: 4, quota: 4 })).toBe('4 / 4');
    expect(formatSandbox({ running: 0, used: 0, quota: 4 })).toBe('0 / 4');
  });

  it('旧版快照没有配额用量字段时显示运行数', () => {
    expect(formatSandbox({ running: 2, quota: 4 })).toBe('2 / 4');
  });

  it('缺值用「—」', () => {
    expect(formatSandbox({ running: 2, quota: null })).toBe('2 / —');
    expect(formatSandbox({ running: null, quota: 4 })).toBe('— / 4');
    expect(formatSandbox({ running: 2, used: null, quota: 4 })).toBe('— / 4');
    expect(formatSandbox(null)).toBe('—');
  });
});
