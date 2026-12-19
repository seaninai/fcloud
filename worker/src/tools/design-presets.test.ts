// 设计系统预设的单测（2026-12，调研报告模块 1）。
//
// 覆盖：
//   - 6 套预设结构完整（id / 名称 / :root 变量 / 字体栈 / 字号 / 间距 / 圆角阴影 / 5 条负面清单）
//   - 每套 ≤ 1.5k token 预算
//   - 每套都禁「紫蓝渐变」「纯黑纯白硬切」「三列均分大卡片套娃」（反 AI 味的可执行条目）
//   - apply_design：无参 / list 只给一行简介；合法 id 给完整 token；非法 id 给可选清单
//   - 纯原创：不含 Aceternity / React Bits / unDraw 等有授权限制的内容，也没有外链资源
//   - 工具注册在 GENERAL_TOOLS 里（网页任务才拿得到）
import { describe, expect, it } from 'vitest';
import {
  DESIGN_PRESETS,
  DESIGN_PRESET_IDS,
  PRESET_TOKEN_BUDGET,
  applyDesignTool,
  estimateTokens,
  renderPreset,
  renderPresetList,
  type DesignPreset,
} from './design-presets.js';
import { findTool, toolsForTask } from './index.js';

/** 每套预设的所有可见文本（用于 token 预算与禁用内容检查）。 */
const fullText = (preset: DesignPreset): string =>
  [preset.label, preset.labelEn, preset.tagline, preset.bestFor, preset.cssVars,
    preset.fontStack, preset.typeScale, preset.rhythm, preset.depth, ...preset.avoid,
    ...(preset.chartPalette ?? [])].join('\n');

describe('6 套预设的结构完整', () => {
  it('正好 6 套，id 与 DESIGN_PRESET_IDS 一一对应且不重复', () => {
    expect(DESIGN_PRESETS).toHaveLength(6);
    expect(DESIGN_PRESETS.map((p) => p.id)).toEqual([...DESIGN_PRESET_IDS]);
    expect(new Set(DESIGN_PRESET_IDS).size).toBe(6);
  });

  it('需求点名的 6 个 id 都在', () => {
    for (const id of ['editorial-paper', 'warm-craft', 'swiss-grid', 'dark-studio', 'data-report', 'playful-pop']) {
      expect(DESIGN_PRESET_IDS).toContain(id);
    }
  });

  it.each(DESIGN_PRESETS.map((p) => [p.id, p] as const))('%s 各字段齐全且非空', (id, preset) => {
    expect(preset.id).toBe(id);
    expect(preset.label.length).toBeGreaterThan(0);
    expect(preset.labelEn.length).toBeGreaterThan(0);
    expect(preset.tagline.length).toBeGreaterThan(10);
    expect(preset.bestFor.length).toBeGreaterThan(3);
    expect(preset.fontStack).toContain('font-family');
    expect(preset.typeScale.length).toBeGreaterThan(10);
    expect(preset.rhythm.length).toBeGreaterThan(10);
    expect(preset.depth.length).toBeGreaterThan(10);
  });

  it.each(DESIGN_PRESETS.map((p) => [p.id, p] as const))('%s 的 :root 变量齐 5 类语义色 + 边框/圆角/阴影', (id, preset) => {
    const css = preset.cssVars;
    expect(css.startsWith(':root {')).toBe(true);
    expect(css.trimEnd().endsWith('}')).toBe(true);
    // 主色 / 辅色 / 表面色 / 文字层级 / 边框 / 圆角 / 阴影
    for (const name of ['--bg', '--ink', '--ink-soft', '--accent', '--surface', '--border', '--radius', '--shadow']) {
      expect(css, `${id} 缺 ${name}`).toContain(`${name}:`);
    }
    // 至少 3 层文字层级（ink / ink-soft / ink-faint）
    const inkLevels = ['--ink', '--ink-soft', '--ink-faint'].filter((n) => css.includes(`${n}:`));
    expect(inkLevels.length, `${id} 文字层级不足`).toBeGreaterThanOrEqual(3);
  });

  it.each(DESIGN_PRESETS.map((p) => [p.id, p] as const))('%s 恰好 5 条负面清单，且每条都可执行', (id, preset) => {
    expect(preset.avoid).toHaveLength(5);
    for (const item of preset.avoid) {
      expect(item.startsWith('不要'), `${id}: ${item}`).toBe(true);
      expect(item.length).toBeGreaterThan(12);
    }
  });

  it('字体栈无外网依赖：不含 https / @import / url(', () => {
    for (const preset of DESIGN_PRESETS) {
      const font = preset.fontStack;
      expect(font, preset.id).not.toContain('http');
      expect(font, preset.id).not.toContain('@import');
      expect(font, preset.id).not.toContain('url(');
    }
  });
});

describe('反「通用紫蓝渐变 AI 味」的负面清单', () => {
  it.each(DESIGN_PRESETS.map((p) => [p.id, p] as const))('%s 禁紫蓝渐变', (id, preset) => {
    const text = preset.avoid.join('\n');
    expect(text, id).toContain('紫蓝');
    expect(text, id).toMatch(/渐变/);
  });

  it.each(DESIGN_PRESETS.map((p) => [p.id, p] as const))('%s 禁纯黑纯白硬切', (id, preset) => {
    const text = preset.avoid.join('\n');
    // 允许两种写法：明确写 #000 / #fff，或写「纯黑 / 纯白」
    expect(text, id).toMatch(/#000|纯黑/);
    expect(text, id).toMatch(/#fff|纯白/);
  });

  it.each(DESIGN_PRESETS.map((p) => [p.id, p] as const))('%s 禁三列均分大卡片套娃', (id, preset) => {
    expect(preset.avoid.join('\n'), id).toContain('三列均分大卡片');
  });

  it('data-report 提供了 6 色图表配色（给 report-chart 用）', () => {
    const report = DESIGN_PRESETS.find((p) => p.id === 'data-report')!;
    expect(report.chartPalette).toHaveLength(6);
    for (const hex of report.chartPalette!) expect(hex).toMatch(/^#[0-9a-f]{6}$/i);
    // 其它预设不给图表配色（避免误用）
    for (const preset of DESIGN_PRESETS) {
      if (preset.id !== 'data-report') expect(preset.chartPalette).toBeNull();
    }
  });
});

describe('token 预算 ≤1.5k', () => {
  it('预算常量就是 1500', () => {
    expect(PRESET_TOKEN_BUDGET).toBe(1_500);
  });

  it.each(DESIGN_PRESETS.map((p) => [p.id, p] as const))('%s 的完整定义（含图表配色）不超过上限', (id, preset) => {
    const rendered = renderPreset(preset, { includeChartPalette: true });
    expect(estimateTokens(rendered), `${id} 超预算`).toBeLessThanOrEqual(PRESET_TOKEN_BUDGET);
  });

  it('estimateTokens 口径：CJK 1 字 ≈ 1 token，其余 4 字符 ≈ 1', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('中文四字')).toBe(4);
    expect(estimateTokens('abcdefgh')).toBe(2);
  });

  it('list 模式总量很小（只给一行简介，不塞完整 token）', () => {
    expect(estimateTokens(renderPresetList())).toBeLessThanOrEqual(600);
  });
});

describe('apply_design 工具行为', () => {
  it('不传 preset → 只返回 6 套的一行简介，不返回完整 CSS', async () => {
    const res = await applyDesignTool.run({}, { sandbox: null as never });
    expect(res.ok).toBe(true);
    const data = JSON.parse(res.content);
    expect(data.presets).toHaveLength(6);
    expect(data.hint).toContain('editorial-paper');
    expect(data.hint).toContain('data-report');
    // 不能有完整 CSS 变量块（那是按需注入的意义）
    expect(res.content).not.toContain(':root {');
    expect(res.summary).toContain('6 套预设');
  });

  it('preset: "list" 与不传等价', async () => {
    const res = await applyDesignTool.run({ preset: 'list' }, { sandbox: null as never });
    expect(JSON.parse(res.content).presets).toHaveLength(6);
    expect(res.content).not.toContain(':root {');
  });

  it('合法 preset → 返回完整 CSS 变量 + 字体 + 节奏 + 5 条负面清单', async () => {
    const res = await applyDesignTool.run({ preset: 'editorial-paper' }, { sandbox: null as never });
    expect(res.ok).toBe(true);
    const data = JSON.parse(res.content);
    expect(data.preset).toBe('editorial-paper');
    expect(data.css).toContain(':root {');
    expect(data.css).toContain('--accent:');
    expect(data.fontStack).toContain('font-family');
    expect(data.avoid).toHaveLength(5);
    expect(data.brief).toContain('不要做');
    expect(data.estimatedTokens).toBeGreaterThan(0);
    expect(data.estimatedTokens).toBeLessThanOrEqual(PRESET_TOKEN_BUDGET);
  });

  it('include_chart_palette=true 时只有 data-report 带回图表配色', async () => {
    const withPalette = JSON.parse((await applyDesignTool.run(
      { preset: 'data-report', include_chart_palette: true }, { sandbox: null as never },
    )).content);
    expect(withPalette.chartPalette).toHaveLength(6);
    expect(withPalette.brief).toContain('图表配色');

    const other = JSON.parse((await applyDesignTool.run(
      { preset: 'swiss-grid', include_chart_palette: true }, { sandbox: null as never },
    )).content);
    expect(other.chartPalette).toBeUndefined();
  });

  it('不传 include_chart_palette 时默认不带图表配色', async () => {
    const data = JSON.parse((await applyDesignTool.run({ preset: 'data-report' }, { sandbox: null as never })).content);
    expect(data.chartPalette).toBeUndefined();
    expect(data.brief).not.toContain('图表配色');
  });

  it('非法 preset：ok=false、错误里列出合法 id，不抛异常', async () => {
    const res = await applyDesignTool.run({ preset: 'purple-gradient-ai' }, { sandbox: null as never });
    expect(res.ok).toBe(false);
    const data = JSON.parse(res.content);
    expect(data.error).toContain('未知设计预设');
    expect(data.error).toContain('editorial-paper');
    expect(data.presets).toEqual([...DESIGN_PRESET_IDS]);
    // 非法输入不能偷偷返回某套默认 token
    expect(res.content).not.toContain(':root {');
  });

  it('preset 不是字符串（传数字）按「未提供」处理，只列表', async () => {
    const res = await applyDesignTool.run({ preset: 123 }, { sandbox: null as never });
    expect(res.ok).toBe(true);
    expect(JSON.parse(res.content).presets).toHaveLength(6);
  });

  it('schema 声明两个参数，preset 不是必填（无参也能调）', () => {
    const params = applyDesignTool.schema.function.parameters!;
    expect(Object.keys(params.properties ?? {}).sort()).toEqual(['include_chart_palette', 'preset']);
    expect(params.required ?? []).toEqual([]);
    expect(applyDesignTool.schema.function.name).toBe('apply_design');
  });
});

describe('工具注册与授权边界', () => {
  it('apply_design 在 GENERAL_TOOLS 里（site / docx / xlsx / slides / review 都拿得到）', () => {
    for (const type of ['site', 'slides', 'review', 'docx', 'xlsx'] as const) {
      const names = toolsForTask(type).map((t) => t.schema.function.name);
      expect(names, type).toContain('apply_design');
    }
  });

  it('findTool 能按名字找到它', () => {
    expect(findTool('apply_design')).toBe(applyDesignTool);
  });

  it('纯原创：不含 Aceternity / React Bits / unDraw 等有授权限制的内容', () => {
    const all = DESIGN_PRESETS.map(fullText).join('\n');
    for (const banned of ['Aceternity', 'aceternity', 'React Bits', 'react-bits', 'unDraw', 'undraw', 'DiceBear', 'Hero Patterns']) {
      expect(all, `不应出现 ${banned}`).not.toContain(banned);
    }
  });

  it('零外网依赖：预设文本里没有 URL / CDN / 外链字体', () => {
    const all = DESIGN_PRESETS.map(fullText).join('\n');
    expect(all).not.toMatch(/https?:\/\//);
    expect(all).not.toContain('cdn.');
    expect(all).not.toContain('@import');
    expect(all).not.toContain('fonts.googleapis');
  });

  it('不用 OKLCH（沙箱浏览器版本不确定，统一用 hex / px / rem）', () => {
    const all = DESIGN_PRESETS.map(fullText).join('\n');
    expect(all).not.toContain('oklch(');
    expect(all).not.toContain('lab(');
  });
});
