// compare.mjs 的快照测试：两份**固定**的结果文件 → 稳定的 markdown。
//
// 快照的意义：以后改 compare 的算法（口径、排序、标注）时，diff 会直接显示在 PR 里。
// 结果文件在 __fixtures__/ 下，是手写的固定数据（不依赖任何真实环境）。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MIN_SAMPLE,
  directionOf,
  findChanges,
  findRegressions,
  formatTokens,
  groupByCategory,
  groupStats,
  METRICS,
  renderComparison,
} from '../compare.mjs';

const fixtureDir = join(import.meta.dirname, '__fixtures__');

function load(name) {
  return JSON.parse(readFileSync(join(fixtureDir, name), 'utf8'));
}

const before = load('compare-before.json');
const after = load('compare-after.json');

describe('groupStats：口径（没有样本不是 0）', () => {
  it('成功率 / 平均耗时 / 轮数 / 调用次数 / token / 继续比例', () => {
    const stats = groupStats([
      { status: 'completed', pass: true, durationMs: 1000, turns: 3, toolCalls: 4, tokensIn: 100, tokensOut: 50, autoContinue: { times: 0 } },
      { status: 'completed', pass: false, durationMs: 3000, turns: 7, toolCalls: 6, tokensIn: 200, tokensOut: 100, autoContinue: { times: 1 } },
      { status: 'failed' },
    ]);
    expect(stats.completed).toBe(2);
    expect(stats.runs).toBe(3);
    expect(stats.successRate).toBe(0.5);
    expect(stats.avgDurationMs).toBe(2000);
    expect(stats.avgTurns).toBe(5);
    expect(stats.avgToolCalls).toBe(5);
    expect(stats.avgTokens).toBe(225);
    expect(stats.continueRate).toBe(0.5);
  });

  it('没有 completed → 全部 null（不是 0）', () => {
    const stats = groupStats([{ status: 'failed' }]);
    expect(stats).toMatchObject({
      completed: 0, successRate: null, avgDurationMs: null, avgTurns: null, avgToolCalls: null, avgTokens: null, continueRate: null,
    });
  });

  it('metrics 缺失（老环境没接口）时调用次数与 token 是 null，不影响其它指标', () => {
    const stats = groupStats([{ status: 'completed', pass: true, durationMs: 1000, toolCalls: null, tokensIn: null, tokensOut: null }]);
    expect(stats.successRate).toBe(1);
    expect(stats.avgToolCalls).toBeNull();
    expect(stats.avgTokens).toBeNull();
  });

  it('负值 / 非数字被跳过（不让脏数据拉低均值）', () => {
    const stats = groupStats([
      { status: 'completed', pass: true, durationMs: 1000, toolCalls: 2 },
      { status: 'completed', pass: true, durationMs: -5, toolCalls: 'x' },
    ]);
    expect(stats.avgDurationMs).toBe(1000);
    expect(stats.avgToolCalls).toBe(2);
  });
});

describe('groupByCategory：顺序稳定', () => {
  it('按题库里首次出现的顺序，最后是「总体」', () => {
    const groups = groupByCategory(
      [{ category: 'game' }, { category: 'web' }],
      [{ category: 'web' }, { category: 'game' }, { category: 'docx' }],
    );
    expect(groups.map((group) => group.category)).toEqual(['web', 'game', 'docx', '总体']);
  });

  it('结果里有题库外的 category 也不丢', () => {
    const groups = groupByCategory([{ category: 'legacy' }], [{ category: 'web' }]);
    expect(groups.map((group) => group.category)).toEqual(['web', 'legacy', '总体']);
  });
});

describe('findRegressions：改前通过、改后失败', () => {
  it('3/3 → 0/3 算回归；3/3 → 2/3 不算', () => {
    const regressions = findRegressions(
      [
        { caseId: 'a', status: 'completed', pass: true },
        { caseId: 'a', status: 'completed', pass: true },
        { caseId: 'a', status: 'completed', pass: true },
        { caseId: 'b', status: 'completed', pass: true },
        { caseId: 'b', status: 'completed', pass: true },
        { caseId: 'b', status: 'completed', pass: true },
      ],
      [
        { caseId: 'a', status: 'completed', pass: false },
        { caseId: 'a', status: 'completed', pass: false },
        { caseId: 'a', status: 'completed', pass: false },
        { caseId: 'b', status: 'completed', pass: true },
        { caseId: 'b', status: 'completed', pass: true },
        { caseId: 'b', status: 'completed', pass: false },
      ],
    );
    expect(regressions).toHaveLength(1);
    expect(regressions[0]).toMatchObject({ caseId: 'a', before: '3/3', after: '0/3' });
  });

  it('改前就失败的题不算回归；只在一边出现的题也不算', () => {
    const regressions = findRegressions(
      [{ caseId: 'a', status: 'completed', pass: false }, { caseId: 'only-before', status: 'completed', pass: true }],
      [{ caseId: 'a', status: 'completed', pass: false }, { caseId: 'only-after', status: 'completed', pass: false }],
    );
    expect(regressions).toEqual([]);
  });

  it('执行出错（status=failed）的改后样本不计入通过次数 → 会算成回归', () => {
    const regressions = findRegressions(
      [{ caseId: 'a', status: 'completed', pass: true }],
      [{ caseId: 'a', status: 'failed' }],
    );
    // 改后一次都没跑完，就是「改后失败」
    expect(regressions).toHaveLength(1);
    expect(regressions[0].after).toBe('0/0');
  });

  it('回归原因取改后最后一次失败的原因', () => {
    const regressions = findRegressions(
      [{ caseId: 'a', status: 'completed', pass: true }],
      [
        { caseId: 'a', status: 'completed', pass: false, reasons: ['旧原因'] },
        { caseId: 'a', status: 'completed', pass: false, reasons: ['新原因'] },
      ],
    );
    expect(regressions[0].reasons).toEqual(['新原因']);
  });
});

describe('findChanges：只列有变化的题', () => {
  it('通过次数变化的题才列出', () => {
    const changes = findChanges(
      [{ caseId: 'a', status: 'completed', pass: true }, { caseId: 'b', status: 'completed', pass: true }],
      [{ caseId: 'a', status: 'completed', pass: false }, { caseId: 'b', status: 'completed', pass: true }],
    );
    expect(changes.map((change) => change.caseId)).toEqual(['a']);
  });
});

describe('directionOf / formatTokens', () => {
  const success = METRICS.find((metric) => metric.key === 'successRate');
  const duration = METRICS.find((metric) => metric.key === 'avgDurationMs');

  it('升高是好 → ✅；升高是坏 → ⚠️', () => {
    expect(directionOf(success, 0.5, 0.8)).toBe('✅');
    expect(directionOf(success, 0.8, 0.5)).toBe('⚠️');
    expect(directionOf(duration, 90_000, 60_000)).toBe('✅');
    expect(directionOf(duration, 60_000, 90_000)).toBe('⚠️');
  });

  it('低于阈值算持平（不把噪声当改进）；缺值也持平', () => {
    expect(directionOf(duration, 60_000, 60_500)).toBe('');
    expect(directionOf(success, null, 0.9)).toBe('');
    expect(directionOf(success, 0.9, null)).toBe('');
  });

  it('token 数字用 万 / 亿 显示', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(9_999)).toBe('9999');
    expect(formatTokens(32_000)).toBe('3.2 万');
    expect(formatTokens(2_500_000)).toBe('250.0 万');
    expect(formatTokens(120_000_000)).toBe('1.2 亿');
  });
});

describe('renderComparison：快照', () => {
  const markdown = renderComparison(before, after);

  it('结构顺序：回归在最前，然后指标、逐题、复现', () => {
    const regressionsAt = markdown.indexOf('## 回归');
    const metricsAt = markdown.indexOf('## 指标');
    const changesAt = markdown.indexOf('## 逐题变化');
    const reproAt = markdown.indexOf('## 怎么复现');
    expect(regressionsAt).toBeGreaterThan(-1);
    expect(metricsAt).toBeGreaterThan(regressionsAt);
    expect(changesAt).toBeGreaterThan(metricsAt);
    expect(reproAt).toBeGreaterThan(changesAt);
  });

  it('回归小节列出改前通过改后失败的题', () => {
    expect(markdown).toContain('## 回归（改前通过、改后失败）');
    expect(markdown).toContain('| web-redesign-followup | 1/1 | 0/1 |');
  });

  it('指标表包含每个 category 与「总体」，每个指标一张表且有改前 / 改后 / 变化三列', () => {
    expect(markdown).toContain('| web |');
    expect(markdown).toContain('| 总体 |');
    for (const metric of METRICS) {
      expect(markdown).toContain(`### ${metric.label}（${metric.higherIsBetter ? '越高越好' : '越低越好'}）`);
    }
    // 每张指标表的表头都是这三列
    expect(markdown.match(/\| 类别 \| 改前 \| 改后 \| 变化 \|/g)).toHaveLength(METRICS.length);
  });

  it('变好标 ✅、变差标 ⚠️', () => {
    expect(markdown).toContain('✅');
    expect(markdown).toContain('⚠️');
  });

  it(`样本少于 ${MIN_SAMPLE} 的类别标注「样本少，仅供参考」`, () => {
    expect(markdown).toContain('样本少，仅供参考');
    expect(markdown).toContain('少于 3 次');
  });

  it('整份 markdown 快照（改口径时 diff 会显示在这里）', () => {
    expect(markdown).toMatchSnapshot();
  });
});

describe('renderComparison：边界', () => {
  it('两次都没有回归时写「没有回归」', () => {
    const empty = { label: 'x', base: 'http://x', repeat: 1, cases: [], runs: [] };
    const markdown = renderComparison(empty, empty);
    expect(markdown).toContain('没有回归。');
    expect(markdown).toContain('逐题通过情况没有变化。');
    // 全空时指标列画成 —，不是 0
    expect(markdown).toContain('| 总体 | — | — | — |');
    // 样本数表里是 0，不是 —（0 次和「没有这个指标」是两件事）
    expect(markdown).toContain('| 总体 | 0 | 0 |');
  });

  it('结果文件缺 label 时用「改前」「改后」当标题', () => {
    expect(renderComparison({ runs: [] }, { runs: [] })).toContain('# 评测对比：改前 → 改后');
  });

  it('失败原因里的竖线被转义，不会把表格撑破', () => {
    const markdown = renderComparison(
      { label: 'a', runs: [{ caseId: 'x', category: 'web', status: 'completed', pass: true }] },
      { label: 'b', runs: [{ caseId: 'x', category: 'web', status: 'completed', pass: false, reasons: ['a|b'] }] },
    );
    expect(markdown).toContain('a\\|b');
  });
});
