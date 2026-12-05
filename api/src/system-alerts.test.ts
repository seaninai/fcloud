import { describe, expect, it } from 'vitest';
import { buildSystemAlerts } from './system-alerts.js';
import type { PodInfo } from './system.js';

const now = Date.parse('2026-12-01T12:00:00Z');
const hour = 60 * 60 * 1000;
const healthy = {
  node: { name: 'node-1', cpuCores: 4, cpuMillicores: 500, memoryTotalBytes: 1024, memoryUsedBytes: 512, podCount: 6 },
  pods: [],
  sandbox: { running: 1, used: 1, quota: 4, capacityFull: false },
  queues: [
    { name: 'fcloud.tasks', messages: 0, consumers: 1 },
    { name: 'fcloud.render', messages: 0, consumers: 1 },
    { name: 'fcloud.retry', messages: 0, consumers: 0 },
  ],
  storage: { mysqlBytes: 0, artifactBytes: 0 },
};
const restartedPod: PodInfo = {
  name: 'worker-1',
  phase: 'Running',
  ready: true,
  restarts: 2,
  lastRestartAt: new Date(now - 5 * 60 * 1000).toISOString(),
  cpuMillicores: 100,
  memoryBytes: 64 * 1024 ** 2,
};

describe('buildSystemAlerts', () => {
  it('健康快照返回空数组', () => {
    expect(buildSystemAlerts(healthy, now)).toEqual([]);
  });

  it.each(['fcloud.tasks', 'fcloud.render'])('%s 无消费者，即使没有积压也告警', (name) => {
    const queues = healthy.queues.map((queue) => queue.name === name ? { ...queue, consumers: 0 } : queue);
    expect(buildSystemAlerts({ ...healthy, queues }, now)).toEqual([
      { severity: 'critical', message: `${name} 没有 worker 在接任务，新任务会一直排队` },
    ]);
  });

  it('有消费者的工作队列积压不触发无消费者告警', () => {
    const queues = healthy.queues.map((queue) => ({ ...queue, messages: 4 }));
    expect(buildSystemAlerts({ ...healthy, queues }, now)).toEqual([]);
  });

  it.each([0, hour - 1])('Pod 距上次重启 %d 毫秒且累计重启次数大于零时告警', (elapsed) => {
    const pods = [{ ...restartedPod, lastRestartAt: new Date(now - elapsed).toISOString() }];
    expect(buildSystemAlerts({ ...healthy, pods }, now)).toEqual([
      { severity: 'warning', message: 'Pod worker-1 在最近 1 小时内重启过，累计重启 2 次' },
    ]);
  });

  it.each([
    { restarts: 0, lastRestartAt: restartedPod.lastRestartAt },
    { restarts: 2, lastRestartAt: new Date(now - hour).toISOString() },
    { restarts: 2, lastRestartAt: new Date(now - hour - 1).toISOString() },
    { restarts: 2, lastRestartAt: new Date(now + 1).toISOString() },
    { restarts: 2, lastRestartAt: 'invalid' },
    { restarts: 2, lastRestartAt: null },
  ])('Pod 重启次数为 $restarts、最近时间为 $lastRestartAt 时不告警', (status) => {
    expect(buildSystemAlerts({ ...healthy, pods: [{ ...restartedPod, ...status }] }, now)).toEqual([]);
  });

  it('沙箱因资源配额已满且工作队列有积压时，只汇总工作队列的等待任务', () => {
    const sandbox = { running: 3, used: 3, quota: 4, capacityFull: true };
    const queues = healthy.queues.map((queue, i) => ({ ...queue, messages: [2, 3, 10][i]! }));
    expect(buildSystemAlerts({ ...healthy, sandbox, queues }, now)).toEqual([
      { severity: 'info', message: '沙箱已满，5 个任务在排队' },
    ]);
  });

  it('沙箱占满且只有 retry 队列有消息时返回空数组', () => {
    const sandbox = { running: 1, used: 1, quota: 4, capacityFull: true };
    const queues = healthy.queues.map((queue) => queue.name === 'fcloud.retry' ? { ...queue, messages: 4 } : queue);
    expect(buildSystemAlerts({ ...healthy, sandbox, queues }, now)).toEqual([]);
  });

  it('容量尚可时，队列积压不触发配额告警', () => {
    const sandbox = { running: 2, used: 2, quota: 4, capacityFull: false };
    const queues = healthy.queues.map((queue) => ({ ...queue, messages: 2 }));
    expect(buildSystemAlerts({ ...healthy, sandbox, queues }, now)).toEqual([]);
  });

  it('工作队列积压数据缺失时，沙箱已满提示只给出可确认的下限', () => {
    const sandbox = { running: 3, used: 3, quota: 4, capacityFull: true };
    const queues = healthy.queues.map((queue) => ({ ...queue, messages: queue.name === 'fcloud.render' ? null : 3 }));
    expect(buildSystemAlerts({ ...healthy, sandbox, queues }, now)).toEqual([
      { severity: 'info', message: '沙箱已满，至少 3 个任务在排队' },
      { severity: 'info', message: '暂时无法获取部分系统数据（队列）' },
    ]);
  });

  it('积压和消费者未知时，沙箱占满只提示无法采集队列数据', () => {
    const sandbox = { running: 3, used: 3, quota: 4, capacityFull: true };
    const queues = healthy.queues.map((queue) => ({ ...queue, messages: null, consumers: null }));
    expect(buildSystemAlerts({ ...healthy, sandbox, queues }, now)).toEqual([
      { severity: 'info', message: '暂时无法获取部分系统数据（队列）' },
    ]);
  });

  it('有积压但无法判断资源容量时只提示配额数据缺失', () => {
    const sandbox = { running: 4, used: 4, quota: 4, capacityFull: null };
    const queues = healthy.queues.map((queue) => ({ ...queue, messages: 2 }));
    expect(buildSystemAlerts({ ...healthy, sandbox, queues }, now)).toEqual([
      { severity: 'info', message: '暂时无法获取部分系统数据（沙箱配额）' },
    ]);
  });

  it('数据源均不可用时只返回采集提示', () => {
    const unavailable = { node: null, pods: null, sandbox: null, queues: null, storage: null };
    expect(buildSystemAlerts(unavailable, now)).toEqual([
      { severity: 'info', message: '暂时无法获取部分系统数据（节点、Pod、沙箱配额、队列、存储）' },
    ]);
  });
});
