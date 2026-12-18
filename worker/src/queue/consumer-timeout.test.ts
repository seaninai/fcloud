// 线上事故回归：RabbitMQ 默认 consumer_timeout = 30 分钟。
// 任务「等沙箱容量（最多 30 分钟）+ 运行」超过 30 分钟没 ack，broker 就关掉整个 channel
// （PRECONDITION_FAILED: delivery acknowledgement timed out），该 channel 上所有未 ack 的消息被退回、重复投递。
//
// 为什么这里**读源码 + 正则**，而不是 import config.ts 拿默认值：
// WORKER_CAPACITY_MAX_WAIT_MS / WORKER_MAX_DURATION_MS 的默认值是 loadConfig() 函数**内联常量**，
// 导不出来；而且如果把默认值抄成测试里的常量，以后有人把默认值调大，测试照样绿。
// 读源码能保证「改了默认值 / 改了 chart 里的 consumerTimeoutMs，这个测试一定会失败」。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MAX_FIX_ROUNDS, WATCHDOG_MARGIN_MS } from './lifecycle.js';

const read = (...rel: string[]): string => readFileSync(fileURLToPath(new URL(`../../../${rel.join('/')}`, import.meta.url)), 'utf8');

/** 验收 / 收尾的余量：比「容量等待上限 + 看门狗上限」再多留 10 分钟。 */
const MIN_SLACK_MS = 10 * 60_000;

/** 取出 values.yaml 里某个顶层键下面的整段（缩进的行）。 */
function topLevelBlock(yaml: string, key: string): string {
  const lines = yaml.split('\n');
  const start = lines.findIndex((l) => l === `${key}:` || l.startsWith(`${key}:`) && !l.startsWith(' '));
  expect(start, `values.yaml 里找不到顶层键 ${key}:`).toBeGreaterThanOrEqual(0);
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== '' && !line.startsWith(' ')) break; // 回到顶层 = 这一段结束
    out.push(line);
  }
  return out.join('\n');
}

/** 把 `num(env.X, 30 * 60_000)` 这类默认值表达式算成数字（只支持字面量乘字面量）。 */
function evalMs(expr: string, what: string): number {
  const factors = expr.split('*').map((s) => s.trim());
  expect(factors.length, `${what} 的默认值只支持「数字 * 数字」写法，实际是：${expr}`).toBeGreaterThan(0);
  let value = 1;
  for (const f of factors) {
    // 允许 60_000 / 60000 这类下划线分隔的数字
    expect(f, `${what} 的默认值里有无法求值的片段：${f}`).toMatch(/^\d[\d_]*$/);
    value *= Number(f.replace(/_/g, ''));
  }
  expect(Number.isFinite(value), `${what} 的默认值算不出数字：${expr}`).toBe(true);
  return value;
}

/** 从 worker/src/config.ts 源码里抓某个 env 的默认值（拿不到就让测试失败，不要静默跳过）。 */
function defaultFromSource(source: string, re: RegExp, what: string): number {
  const expr = re.exec(source)?.[1];
  expect(expr, `worker/src/config.ts 里找不到 ${what} 的默认值，正则 ${re} 没命中`).toBeTruthy();
  return evalMs(String(expr), what);
}

const values = read('charts', 'fcloud', 'values.yaml');
const configSource = read('worker', 'src', 'config.ts');
const dataTemplate = read('charts', 'fcloud', 'templates', 'data.yaml');

/** chart 里配置的 consumer_timeout（毫秒）。 */
const configuredTimeoutMs = Number(/^\s*consumerTimeoutMs:\s*(\d[\d_]*)\s*$/m.exec(topLevelBlock(values, 'rabbitmq'))?.[1]?.replace(/_/g, ''));

const capacityMaxWaitMs = defaultFromSource(
  configSource,
  /maxWaitMs:\s*num\(env\.WORKER_CAPACITY_MAX_WAIT_MS,\s*([^)]+)\)/,
  'WORKER_CAPACITY_MAX_WAIT_MS',
);
const maxDurationMs = defaultFromSource(
  configSource,
  /maxDurationMs:\s*numAllowZero\(env\.WORKER_MAX_DURATION_MS,\s*([^)]+)\)/,
  'WORKER_MAX_DURATION_MS',
);

/**
 * 看门狗上限（与 lifecycle.ts 的 watchdogLimitMs 同一公式、同一参数）:
 * maxDurationMs × (1 + MAX_FIX_ROUNDS) + WATCHDOG_MARGIN_MS。
 *
 * 这里直接 import 生产常量而不是抄一份：公式改了（比如修复轮上限变了）
 * 或默认值改了，这个断言会跟着变，2 小时盖不住时就会失败。
 */
const watchdogLimit = maxDurationMs * (1 + MAX_FIX_ROUNDS) + WATCHDOG_MARGIN_MS;

/** consumer_timeout 的下限：容量等待 + 看门狗上限 + 余量。 */
const consumerFloorMs = capacityMaxWaitMs + watchdogLimit + MIN_SLACK_MS;

describe('RabbitMQ consumer_timeout', () => {
  it('values.yaml 里配了 consumerTimeoutMs', () => {
    expect(configuredTimeoutMs, 'charts/fcloud/values.yaml 的 rabbitmq 段缺 consumerTimeoutMs').not.toBeNaN();
    expect(configuredTimeoutMs).toBeGreaterThan(0);
  });

  it('consumer_timeout 大于「容量等待上限 + 看门狗上限 + 10 分钟余量」', () => {
    // 看门狗上限 = maxDuration × (1 + 2 轮修复) + 20 分钟 —— 一个任务可能跑 1 次 agent + 最多 2 轮修复。
    expect(
      configuredTimeoutMs,
      `consumerTimeoutMs=${configuredTimeoutMs}ms 必须 > ${consumerFloorMs}ms（容量等待 ${capacityMaxWaitMs}ms + 看门狗 ${watchdogLimit}ms + 余量 ${MIN_SLACK_MS}ms），` +
        '否则「等够容量再跑完一轮 + 修复」的任务会在 ack 前被 broker 关掉 channel',
    ).toBeGreaterThan(consumerFloorMs);
  });

  it('模板真的引用了这个值（防止只改 values 不改模板）', () => {
    expect(dataTemplate).toMatch(/^\s*consumer_timeout = \{\{\s*\.Values\.rabbitmq\.consumerTimeoutMs\s*\|\s*int64\s*\}\}\s*$/m);
  });

  it('rabbitmq 的 pod 模板带 configmap checksum 注解（配置改了要能滚动生效）', () => {
    // 按 --- 切文档，找 rabbitmq 的 StatefulSet；注解必须落在 pod template 的 metadata 里。
    const docs = dataTemplate.split(/^---$/m);
    const sts = docs.find((d) => /^kind:\s*StatefulSet$/m.test(d) && /^\s*name:\s*rabbitmq$/m.test(d));
    expect(sts, 'charts/fcloud/templates/data.yaml 里找不到 rabbitmq 的 StatefulSet').toBeTruthy();
    const body = String(sts);
    const templateAt = body.indexOf('\n  template:');
    expect(templateAt, 'rabbitmq StatefulSet 里找不到 pod template').toBeGreaterThanOrEqual(0);
    const templateSection = body.slice(templateAt);
    expect(templateSection, 'rabbitmq pod template 缺 checksum/config 注解：改了 conf.d 不会滚动重启，新配置不生效').toMatch(
      /^\s*checksum\/config:/m,
    );
  });

  it('等价的 kubectl apply 清单（k8s/13-rabbitmq.yaml）也调大了 consumer_timeout', () => {
    // 这份清单是仓库里唯一直接 apply 的 rabbitmq 配置；没有它就没有「等价清单」，
    // 有的情况下必须和 chart 保持同样量级，否则用哪份部署决定会不会复现事故。
    let directApply = '';
    try {
      directApply = read('k8s', '13-rabbitmq.yaml');
    } catch {
      return; // 清单被移走 / 重命名：跳过，不误报
    }
    if (!/name:\s*rabbitmq-config/.test(directApply)) return; // 不是 rabbitmq 的 ConfigMap 了
    const direct = /^\s*consumer_timeout = (\d[\d_]*)\s*$/m.exec(directApply)?.[1]?.replace(/_/g, '');
    expect(direct, 'k8s/13-rabbitmq.yaml 的 20-fcloud.conf 里没有 consumer_timeout（还是 30 分钟默认值）').toBeTruthy();
    expect(Number(direct)).toBeGreaterThan(consumerFloorMs);
  });
});
