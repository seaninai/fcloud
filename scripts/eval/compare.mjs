#!/usr/bin/env node
// 对比两次评测结果，输出 markdown 表格。
//
//   node scripts/eval/compare.mjs results/before.json results/after.json
//
// 输出结构（顺序固定）：
//   1. 回归（改前通过、改后失败）——**放在最上面**，因为这是最该先看的；
//   2. 按 category + 总体的指标表（成功率 / 平均耗时 / 平均调用次数 / 平均 token / 需要「继续」的比例）；
//   3. 逐题明细（只列状态有变化的题，附失败原因）。
//
// 几个口径要先说清（写进 docs/EVAL.md，也是这份代码的依据）：
//   - 成功率 = completed 且 pass 的运行数 / completed 运行数。分母取**各自文件里**的 completed 数：
//     某一侧少跑了几题，成功率不该被另一侧补齐。
//   - 「平均调用次数」= 工具调用次数（toolCalls），不是模型轮数；
//   - 「需要继续的比例」= autoContinue.times > 0 的运行占比；
//   - 样本数 < 3 的项目标注「样本少，仅供参考」—— 3 是仓库里其它统计（P90 / 均值）的默认门槛。
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/** 样本少于这个数就标注「样本少」。 */
export const MIN_SAMPLE = 3;

/** 差异阈值：变化绝对值小于它时记为「基本持平」（避免 1 秒 / 1% 的噪声被当成改进）。 */
export const EPSILON = {
  successRate: 0.001,
  durationMs: 1000,
  turns: 0.01,
  toolCalls: 0.01,
  tokens: 1,
  continueRate: 0.001,
};

/** 每个指标怎么显示、怎么算差值、往哪个方向是好。 */
export const METRICS = [
  {
    key: 'successRate',
    label: '成功率',
    higherIsBetter: true,
    format: (value) => (value === null ? '—' : `${(value * 100).toFixed(1)}%`),
    delta: (after, before) => (after === null || before === null ? null : after - before),
    formatDelta: (delta) => (delta === null ? '—' : `${delta > 0 ? '+' : ''}${(delta * 100).toFixed(1)} 个百分点`),
    epsilon: EPSILON.successRate,
  },
  {
    key: 'avgDurationMs',
    label: '平均耗时',
    higherIsBetter: false,
    format: (value) => (value === null ? '—' : `${Math.round(value / 1000)}s`),
    delta: (after, before) => (after === null || before === null ? null : after - before),
    formatDelta: (delta) => (delta === null ? '—' : `${delta > 0 ? '+' : ''}${Math.round(delta / 1000)}s`),
    epsilon: EPSILON.durationMs,
  },
  {
    key: 'avgTurns',
    label: '平均轮数',
    higherIsBetter: false,
    format: (value) => (value === null ? '—' : value.toFixed(1)),
    delta: (after, before) => (after === null || before === null ? null : after - before),
    formatDelta: (delta) => (delta === null ? '—' : `${delta > 0 ? '+' : ''}${delta.toFixed(1)}`),
    epsilon: EPSILON.turns,
  },
  {
    key: 'avgToolCalls',
    label: '平均调用次数',
    higherIsBetter: false,
    format: (value) => (value === null ? '—' : value.toFixed(1)),
    delta: (after, before) => (after === null || before === null ? null : after - before),
    formatDelta: (delta) => (delta === null ? '—' : `${delta > 0 ? '+' : ''}${delta.toFixed(1)}`),
    epsilon: EPSILON.toolCalls,
  },
  {
    key: 'avgTokens',
    label: '平均 token',
    higherIsBetter: false,
    format: (value) => (value === null ? '—' : formatTokens(Math.round(value))),
    delta: (after, before) => (after === null || before === null ? null : after - before),
    formatDelta: (delta) => (delta === null ? '—' : `${delta > 0 ? '+' : ''}${formatTokens(Math.round(delta))}`),
    epsilon: EPSILON.tokens,
  },
  {
    key: 'continueRate',
    label: '需要「继续」的比例',
    higherIsBetter: false,
    format: (value) => (value === null ? '—' : `${(value * 100).toFixed(1)}%`),
    delta: (after, before) => (after === null || before === null ? null : after - before),
    formatDelta: (delta) => (delta === null ? '—' : `${delta > 0 ? '+' : ''}${(delta * 100).toFixed(1)} 个百分点`),
    epsilon: EPSILON.continueRate,
  },
];

/** 数值格式：小于 10000 原样，否则「万 / 亿」，避免表格里一排 7 位数。 */
export function formatTokens(value) {
  const abs = Math.abs(value);
  if (abs >= 100_000_000) return `${(value / 100_000_000).toFixed(1)} 亿`;
  if (abs >= 10_000) return `${(value / 10_000).toFixed(1)} 万`;
  return String(value);
}

/**
 * 一组运行的统计（**纯函数**）。没有 completed 运行、或某个指标整组缺值时返回 null —— 
 * 「没有样本」不是 0，表格里画成 —。
 */
export function groupStats(runs) {
  const completed = runs.filter((run) => run.status === 'completed');
  if (completed.length === 0) {
    return {
      runs: runs.length,
      completed: 0,
      successRate: null,
      avgDurationMs: null,
      avgTurns: null,
      avgToolCalls: null,
      avgTokens: null,
      continueRate: null,
    };
  }
  const pass = completed.filter((run) => run.pass).length;
  const durations = completed.map((run) => run.durationMs).filter((v) => typeof v === 'number' && v >= 0);
  const turns = completed.map((run) => run.turns).filter((v) => typeof v === 'number' && v >= 0);
  const calls = completed.map((run) => run.toolCalls).filter((v) => typeof v === 'number' && v >= 0);
  const tokens = completed
    .map((run) => (typeof run.tokensIn === 'number' && typeof run.tokensOut === 'number' ? run.tokensIn + run.tokensOut : null))
    .filter((v) => typeof v === 'number');
  const continued = completed.filter((run) => run.autoContinue?.times > 0).length;
  return {
    runs: runs.length,
    completed: completed.length,
    successRate: pass / completed.length,
    avgDurationMs: mean(durations),
    avgTurns: turns.length ? mean(turns) : null,
    // 工具调用次数：metrics 里没有（老环境 404）时这一项是 null，而不是 0
    avgToolCalls: calls.length ? mean(calls) : null,
    avgTokens: tokens.length ? mean(tokens) : null,
    continueRate: continued / completed.length,
  };
}

function mean(values) {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** 按 category 分组；顺序按「题库里第一次出现的顺序」排，最后追加「总体」。 */
export function groupByCategory(runs, cases) {
  const order = [];
  for (const item of cases ?? []) {
    if (!order.includes(item.category)) order.push(item.category);
  }
  // 结果文件里可能有题库之外 / 题库变更后的 category：追加在后面，不丢数据
  for (const run of runs ?? []) {
    if (!order.includes(run.category)) order.push(run.category);
  }
  const groups = order.map((category) => ({ category, runs: (runs ?? []).filter((run) => run.category === category) }));
  groups.push({ category: '总体', runs: runs ?? [] });
  return groups;
}

/**
 * 找出「改前通过、改后失败」的题（回归）。
 *
 * 口径按**题**而不是按 repeat：只要改前有任何一次通过、改后**没有任何一次**通过，就是回归。
 * 这样 3 次里 3/3 → 0/3 的变化一定会被抓到，而 3/3 → 2/3 这种波动不会误报成回归。
 */
export function findRegressions(beforeRuns, afterRuns) {
  const before = new Map();
  const after = new Map();
  for (const run of beforeRuns ?? []) {
    const entry = before.get(run.caseId) ?? { pass: 0, total: 0, runs: [] };
    if (run.status === 'completed') {
      entry.total += 1;
      if (run.pass) entry.pass += 1;
    }
    entry.runs.push(run);
    before.set(run.caseId, entry);
  }
  for (const run of afterRuns ?? []) {
    const entry = after.get(run.caseId) ?? { pass: 0, total: 0, runs: [] };
    if (run.status === 'completed') {
      entry.total += 1;
      if (run.pass) entry.pass += 1;
    }
    entry.runs.push(run);
    after.set(run.caseId, entry);
  }
  const regressions = [];
  for (const [caseId, beforeEntry] of before) {
    const afterEntry = after.get(caseId);
    if (!afterEntry) continue;
    if (beforeEntry.pass > 0 && afterEntry.pass === 0) {
      // 原因优先取改后最后一次失败的原因（that's what to look at first）
      const reasons = afterEntry.runs
        .filter((run) => run.status === 'completed' && !run.pass)
        .at(-1)?.reasons ?? [];
      regressions.push({
        caseId,
        before: `${beforeEntry.pass}/${beforeEntry.total}`,
        after: `${afterEntry.pass}/${afterEntry.total}`,
        reasons,
      });
    }
  }
  return regressions;
}

/** 逐题的状态变化（只列有变化的，附改后失败原因）。 */
export function findChanges(beforeRuns, afterRuns) {
  const byCase = new Map();
  const add = (runs, phase) => {
    for (const run of runs ?? []) {
      const entry = byCase.get(run.caseId) ?? { caseId: run.caseId, before: { pass: 0, total: 0 }, after: { pass: 0, total: 0 }, reasons: [] };
      if (run.status === 'completed') {
        entry[phase].total += 1;
        if (run.pass) entry[phase].pass += 1;
      }
      if (phase === 'after' && run.status === 'completed' && !run.pass && run.reasons?.length) {
        entry.reasons = run.reasons;
      }
      byCase.set(run.caseId, entry);
    }
  };
  add(beforeRuns, 'before');
  add(afterRuns, 'after');
  return [...byCase.values()].filter((entry) => entry.before.pass !== entry.after.pass);
}

/** 变化的方向：✅ 变好 / ⚠️ 变差 / 不变时返回空字符串。 */
export function directionOf(metric, before, after) {
  if (before === null || after === null) return '';
  const delta = after - before;
  if (Math.abs(delta) < metric.epsilon) return '';
  const better = metric.higherIsBetter ? delta > 0 : delta < 0;
  return better ? '✅' : '⚠️';
}

/** 生成 markdown。`result` 是 run.mjs 写的结果文件内容。 */
export function renderComparison(before, after) {
  const beforeRuns = before?.runs ?? [];
  const afterRuns = after?.runs ?? [];
  const cases = [...(before?.cases ?? [])];
  for (const item of after?.cases ?? []) {
    if (!cases.some((existing) => existing.id === item.id)) cases.push(item);
  }

  const lines = [];
  const beforeLabel = before?.label || '改前';
  const afterLabel = after?.label || '改后';

  lines.push(`# 评测对比：${beforeLabel} → ${afterLabel}`);
  lines.push('');
  lines.push(`- 改前：\`${beforeLabel}\`（${before?.finishedAt ?? before?.startedAt ?? '时间未知'}，repeat ${before?.repeat ?? '?'}，base ${before?.base ?? '?'}）`);
  lines.push(`- 改后：\`${afterLabel}\`（${after?.finishedAt ?? after?.startedAt ?? '时间未知'}，repeat ${after?.repeat ?? '?'}，base ${after?.base ?? '?'}）`);
  lines.push('');

  // ---------- 1. 回归（置顶） ----------
  const regressions = findRegressions(beforeRuns, afterRuns);
  lines.push('## 回归（改前通过、改后失败）');
  lines.push('');
  if (regressions.length === 0) {
    lines.push('没有回归。');
  } else {
    lines.push('| 题目 | 改前通过 | 改后通过 | 改后失败原因 |');
    lines.push('|---|---|---|---|');
    for (const item of regressions) {
      lines.push(`| ${item.caseId} | ${item.before} | ${item.after} | ${escapeCell(item.reasons.join('；') || '—')} |`);
    }
  }
  lines.push('');

  // ---------- 2. 指标表 ----------
  // 每个指标一张表：一张 17 列的宽表在 markdown 里横向滚动就没法看了。
  // 每张表固定三列（改前 / 改后 / 变化），行是 category + 总体。
  lines.push('## 指标');
  lines.push('');
  const groups = groupByCategory([...beforeRuns, ...afterRuns], cases);
  const rows = groups.map((group) => {
    const beforeStats = groupStats(beforeRuns.filter((run) => group.category === '总体' || run.category === group.category));
    const afterStats = groupStats(afterRuns.filter((run) => group.category === '总体' || run.category === group.category));
    return { group, beforeStats, afterStats };
  });

  for (const metric of METRICS) {
    lines.push(`### ${metric.label}（${metric.higherIsBetter ? '越高越好' : '越低越好'}）`);
    lines.push('');
    lines.push('| 类别 | 改前 | 改后 | 变化 |');
    lines.push('|---|---|---|---|');
    for (const { group, beforeStats, afterStats } of rows) {
      const beforeValue = beforeStats[metric.key];
      const afterValue = afterStats[metric.key];
      const direction = directionOf(metric, beforeValue, afterValue);
      const delta = metric.formatDelta(metric.delta(afterValue, beforeValue));
      lines.push(`| ${group.category} | ${metric.format(beforeValue)} | ${metric.format(afterValue)} | ${`${delta} ${direction}`.trim()} |`);
    }
    lines.push('');
  }

  // 样本数单独一张表：成功率的分母就靠它，写在指标后面能直接看出「这个百分比是几次算出来的」
  lines.push('### 样本数（成功率的分子分母）');
  lines.push('');
  lines.push('| 类别 | 改前 completed | 改后 completed |');
  lines.push('|---|---|---|');
  for (const { group, beforeStats, afterStats } of rows) {
    lines.push(`| ${group.category} | ${beforeStats.completed} | ${afterStats.completed} |`);
  }
  lines.push('');

  // 样本门槛按两边里**较少的那个**算：只有 2 次的那一侧不足以支撑结论
  const smallSamples = rows
    .filter(({ beforeStats, afterStats }) => Math.min(beforeStats.completed, afterStats.completed) < MIN_SAMPLE)
    .map(({ group }) => group.category);
  if (smallSamples.length) {
    lines.push(`> 这些类别：${smallSamples.join('、')}。**样本少，仅供参考**（少于 ${MIN_SAMPLE} 次的结论可能只是波动）。`);
    lines.push('');
  }

  // ---------- 3. 逐题变化 ----------
  const changes = findChanges(beforeRuns, afterRuns);
  lines.push('## 逐题变化');
  lines.push('');
  if (changes.length === 0) {
    lines.push('逐题通过情况没有变化。');
  } else {
    lines.push('| 题目 | 改前 → 改后（通过次数） | 方向 | 改后失败原因 |');
    lines.push('|---|---|---|---|');
    for (const item of changes) {
      // 通过次数变多 = 变好 ✅；变少 = 变差 ⚠️
      const direction = item.after.pass > item.before.pass ? '✅' : '⚠️';
      lines.push(`| ${item.caseId} | ${item.before.pass}/${item.before.total} → ${item.after.pass}/${item.after.total} | ${direction} | ${escapeCell(item.reasons.join('；') || '—')} |`);
    }
  }
  lines.push('');

  // ---------- 4. 复现信息 ----------
  lines.push('## 怎么复现');
  lines.push('');
  lines.push('```bash');
  lines.push('EVAL_COOKIE=<你的 fc_sess> node scripts/eval/run.mjs \\');
  lines.push(`  --base ${after?.base ?? '<URL>'} --cases all --repeat ${after?.repeat ?? 3} \\`);
  lines.push(`  --out results/${afterLabel}.json --label ${afterLabel}`);
  lines.push('node scripts/eval/compare.mjs results/before.json results/after.json');
  lines.push('```');
  lines.push('');
  return lines.join('\n');
}

function escapeCell(text) {
  return String(text).replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

export const USAGE = `用法：
  node scripts/eval/compare.mjs results/a.json results/b.json [--out <path>]

把 a（改前）与 b（改后）对比，输出 markdown 到 stdout；给了 --out 就同时写文件。
`;

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  (async () => {
    const argv = process.argv.slice(2);
    let out = '';
    const files = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--out') {
        out = argv[++i] ?? '';
        if (!out) throw new Error('--out 需要一个路径');
      } else if (argv[i] === '--help' || argv[i] === '-h') {
        console.log(USAGE);
        return;
      } else {
        files.push(argv[i]);
      }
    }
    if (files.length !== 2) throw new Error(`需要恰好两个结果文件\n\n${USAGE}`);
    const [beforeRaw, afterRaw] = await Promise.all(files.map(async (path) => JSON.parse(await readFile(path, 'utf8'))));
    const markdown = renderComparison(beforeRaw, afterRaw);
    if (out) {
      const { writeFile, mkdir } = await import('node:fs/promises');
      const { dirname, resolve } = await import('node:path');
      await mkdir(dirname(resolve(out)), { recursive: true });
      await writeFile(out, markdown);
      console.log(`已写入 ${out}`);
    } else {
      console.log(markdown);
    }
  })().catch((error) => {
    console.error(error?.message ?? error);
    process.exitCode = 2;
  });
}
