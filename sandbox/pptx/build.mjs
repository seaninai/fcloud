#!/usr/bin/env node
// fcloud 沙箱内的 PPTX 生成器：读一份 JSON spec，用 pptxgenjs 生成 16:9 的 .pptx。
//
// 为什么提供这个 helper（而不是让模型直接写 pptxgenjs 代码）：
//   - 16:9 / 中文字体 / 标题+要点 / 表格 / 图表这些版式约束固定下来，模型只负责内容；
//   - 每次任务的 token 和试错轮数可控，不会因为 API 记错浪费轮次；
//   - 模型仍然用 Node + pptxgenjs 生成（本文件就是 pptxgenjs 调用），符合交付要求。
//
// 用法：
//   node /opt/pptx/build.mjs /workspace/deck.json /workspace/dist/季度复盘.pptx
//
// spec 形状：
//   {
//     "title": "季度复盘",
//     "subtitle": "2026 Q3",                 // 可选，封面副标题
//     "theme": { "accent": "1F4E79" },       // 可选，6 位 hex，不带 #
//     "slides": [
//       { "title": "封面", "subtitle": "2026 Q3" },
//       { "title": "核心数据", "bullets": ["收入 1.2 亿", "同比 +18%"] },
//       { "title": "渠道", "bullets": ["直营占比 62%"], "table": { "headers": ["渠道","占比"], "rows": [["直营","62%"]] } },
//       { "title": "增长", "bullets": ["连续 4 季度增长"], "chart": { "type": "bar", "categories": ["Q1","Q2"], "series": [{"name":"收入","values":[10,20]}] } }
//     ]
//   }
//
// 第一页是封面；其余每页至少一个标题；bullets / table / chart 至少有一个。
import { mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import pptxgen from 'pptxgenjs';

const DIST = '/workspace/dist';
const FONT = 'Noto Sans CJK SC';
const MAX_BULLETS = 6;
const MAX_BULLET_CHARS = 90;
const MAX_TABLE_ROWS = 8;
const MAX_TABLE_COLS = 6;
const MAX_SERIES = 4;
const MAX_CATEGORIES = 12;
const SLIDE_W = 10;
const SLIDE_H = 5.625;

function fail(message) {
  console.log(JSON.stringify({ ok: false, error: message }));
  process.exit(1);
}

function isHex(value) {
  return typeof value === 'string' && /^[0-9a-f]{6}$/i.test(value);
}

function text(value, max = 120) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, max);
}

function sanitizeBase(name) {
  const raw = text(name, 160) || '演示文稿';
  return raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+$/, '演示文稿')
    .slice(0, 120) || '演示文稿';
}

function parseSpec(path) {
  let spec;
  try {
    spec = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`读不了 JSON spec：${error.message}`);
  }
  if (!spec || typeof spec !== 'object' || !Array.isArray(spec.slides) || spec.slides.length === 0) {
    fail('spec.slides 必须是非空数组');
  }
  if (spec.slides.length > 30) fail('slide 数量超过 30');
  return spec;
}

function slideBullets(slide, index) {
  const bullets = Array.isArray(slide.bullets) ? slide.bullets : [];
  if (bullets.length > MAX_BULLETS) {
    fail(`第 ${index + 1} 页要点超过 ${MAX_BULLETS} 条；每页只讲一件事`);
  }
  return bullets.map((item, i) => {
    const value = text(item, MAX_BULLET_CHARS);
    if (!value) fail(`第 ${index + 1} 页第 ${i + 1} 条要点为空`);
    if (typeof item === 'string' && item.trim().length > MAX_BULLET_CHARS) {
      fail(`第 ${index + 1} 页第 ${i + 1} 条要点超过 ${MAX_BULLET_CHARS} 字；请拆成两条`);
    }
    return value;
  });
}

function tableData(slide, index) {
  const table = slide.table;
  if (!table) return null;
  if (!Array.isArray(table.headers) || !Array.isArray(table.rows)) {
    fail(`第 ${index + 1} 页 table 需要 headers 和 rows 数组`);
  }
  if (table.headers.length > MAX_TABLE_COLS) fail(`第 ${index + 1} 页表格超过 ${MAX_TABLE_COLS} 列；请拆页`);
  if (table.rows.length > MAX_TABLE_ROWS) fail(`第 ${index + 1} 页表格超过 ${MAX_TABLE_ROWS} 行；请拆页`);
  const headers = table.headers;
  if (headers.length === 0 || headers.some((h) => !text(h))) fail(`第 ${index + 1} 页表格表头为空`);
  const rows = table.rows;
  if (rows.length === 0) fail(`第 ${index + 1} 页表格没有数据行`);
  if (rows.some((row) => !Array.isArray(row))) fail(`第 ${index + 1} 页表格行必须是数组`);
  if (rows.some((row) => row.length > headers.length)) fail(`第 ${index + 1} 页表格某行比表头多列`);
  return { headers: headers.map((h) => text(h, 40)), rows: rows.map((row) => row.map((cell) => text(String(cell ?? ''), 60))) };
}

function chartData(slide, index) {
  const chart = slide.chart;
  if (!chart) return null;
  const type = text(chart.type, 20).toLowerCase() || 'bar';
  if (!['bar', 'line', 'pie', 'doughnut'].includes(type)) fail(`第 ${index + 1} 页图表类型只支持 bar/line/pie/doughnut`);
  if (!Array.isArray(chart.categories) || !Array.isArray(chart.series)) fail(`第 ${index + 1} 页 chart 需要 categories 和 series`);
  if (chart.categories.length > MAX_CATEGORIES) fail(`第 ${index + 1} 页图表超过 ${MAX_CATEGORIES} 个分类；请拆页`);
  if (chart.series.length > MAX_SERIES) fail(`第 ${index + 1} 页图表超过 ${MAX_SERIES} 个系列`);
  const categories = chart.categories.map((c) => text(String(c), 30));
  const series = chart.series.map((s) => {
    if (!s || !Array.isArray(s.values)) fail(`第 ${index + 1} 页图表的 series 需要 values`);
    if (s.values.length > categories.length) fail(`第 ${index + 1} 页图表某系列的值比分类多`);
    const values = s.values.map((v) => Number(v));
    if (values.some((v) => !Number.isFinite(v))) fail(`第 ${index + 1} 页图表 values 必须是数字`);
    return { name: text(s.name, 40) || '系列', labels: categories, values };
  });
  if (categories.length === 0 || series.length === 0) fail(`第 ${index + 1} 页图表没有数据`);
  return { type, categories, series };
}

const [specPath, outArg] = process.argv.slice(2);
if (!specPath || !outArg) fail('用法：node /opt/pptx/build.mjs <spec.json> <output.pptx>');

const spec = parseSpec(specPath);
const outAbs = resolve(outArg);
if (dirname(outAbs) !== resolve(DIST)) fail(`输出必须直接放在 ${DIST} 下`);
if (!outAbs.toLowerCase().endsWith('.pptx')) fail('输出文件名必须以 .pptx 结尾');
const outFile = resolve(DIST, `${sanitizeBase(basename(outAbs, '.pptx'))}.pptx`);
mkdirSync(DIST, { recursive: true });

const accent = isHex(spec.theme && spec.theme.accent) ? spec.theme.accent : '1F4E79';
const textColor = '222222';
const muted = '5B6573';
const light = 'F2F5F9';

const pptx = new pptxgen();
pptx.layout = 'LAYOUT_16x9';
pptx.author = 'fcloud';
pptx.company = 'fcloud';
pptx.subject = text(spec.title, 120);
pptx.title = text(spec.title, 120);
pptx.lang = 'zh-CN';
pptx.theme = { headFontFace: FONT, bodyFontFace: FONT, lang: 'zh-CN' };

function addText(slide, value, options) {
  slide.addText(value, { fontFace: FONT, ...options });
}

function addFooter(slide, page, total) {
  addText(slide, `${page} / ${total}`, {
    x: SLIDE_W - 0.95, y: SLIDE_H - 0.38, w: 0.7, h: 0.24,
    fontSize: 9, color: muted, align: 'right', margin: 0,
  });
}

function addCover(slide, item, total) {
  slide.background = { color: accent };
  const title = text(item.title, 60) || text(spec.title, 60) || '演示文稿';
  const subtitle = text(item.subtitle ?? spec.subtitle, 80);
  addText(slide, title, {
    x: 0.8, y: 1.75, w: 8.4, h: 1.15, fontSize: 36, bold: true, color: 'FFFFFF',
    align: 'center', valign: 'middle', margin: 0,
  });
  if (subtitle) {
    addText(slide, subtitle, {
      x: 0.8, y: 3.02, w: 8.4, h: 0.5, fontSize: 17, color: 'E8EEF5', align: 'center', margin: 0,
    });
  }
  addText(slide, text(spec.title, 60), {
    x: 0.8, y: SLIDE_H - 0.62, w: 8.4, h: 0.3, fontSize: 10, color: 'D6E2EE', align: 'center', margin: 0,
  });
  addFooter(slide, 1, total);
}

function addContent(slide, item, index, total) {
  slide.background = { color: 'FFFFFF' };
  const title = text(item.title, 60) || `第 ${index + 1} 页`;
  addText(slide, title, {
    x: 0.55, y: 0.35, w: 8.9, h: 0.7, fontSize: 26, bold: true, color: textColor, margin: 0, valign: 'middle',
  });
  slide.addShape(pptx.ShapeType.rect, { x: 0.55, y: 1.12, w: 1.25, h: 0.06, fill: { color: accent }, line: { color: accent } });

  const bullets = slideBullets(item, index);
  const table = tableData(item, index);
  const chart = chartData(item, index);
  const visual = table || chart;
  const bodyTop = 1.38;
  const bodyH = 3.85;
  const textW = visual ? 4.05 : 8.9;
  const textX = 0.55;

  if (bullets.length > 0) {
    const runs = bullets.map((value, i) => ({
      text: value,
      options: { bullet: { code: '2022' }, breakLine: i < bullets.length - 1, paraSpaceAfter: 8 },
    }));
    addText(slide, runs, {
      x: textX, y: bodyTop, w: textW, h: bodyH, fontSize: bullets.length > 4 ? 14 : 16,
      color: textColor, valign: 'top', margin: 0.05, breakLine: false,
    });
  } else if (!visual) {
    addText(slide, '（本页要点待补充）', { x: textX, y: bodyTop, w: textW, h: 0.6, fontSize: 16, color: muted, margin: 0 });
  }

  if (table) {
    const startX = bullets.length > 0 ? 4.85 : 1.0;
    const width = bullets.length > 0 ? 4.55 : 8.0;
    const header = table.headers.map((h) => ({
      text: h,
      options: { bold: true, color: 'FFFFFF', fill: { color: accent }, align: 'center', valign: 'middle' },
    }));
    const rows = table.rows.map((row) => row.map((cell) => ({ text: cell, options: { color: textColor, valign: 'middle' } })));
    slide.addTable([header, ...rows], {
      x: startX, y: bodyTop, w: width,
      colW: Array.from({ length: table.headers.length }, () => width / table.headers.length),
      rowH: 0.34, fontSize: 10, fontFace: FONT,
      border: { type: 'solid', pt: 0.5, color: 'D9E1EA' },
      fill: { color: 'FFFFFF' }, margin: 0.05, autoPage: false,
    });
  }

  if (chart) {
    const startX = bullets.length > 0 ? 4.85 : 1.0;
    const width = bullets.length > 0 ? 4.55 : 8.0;
    const chartType = chart.type === 'line' ? pptx.ChartType.line
      : chart.type === 'pie' ? pptx.ChartType.pie
      : chart.type === 'doughnut' ? pptx.ChartType.doughnut
      : pptx.ChartType.bar;
    slide.addChart(chartType, chart.series, {
      x: startX, y: bodyTop, w: width, h: 3.6,
      showLegend: chart.series.length > 1 || chart.type === 'pie' || chart.type === 'doughnut',
      legendPos: 'b', legendFontFace: FONT, legendFontSize: 9,
      catAxisLabelFontFace: FONT, catAxisLabelFontSize: 9,
      valAxisLabelFontFace: FONT, valAxisLabelFontSize: 9,
      chartColors: [accent, 'C55A11', '70AD47', '7030A0'],
      showValue: false, showPercent: chart.type === 'pie' || chart.type === 'doughnut',
      dataLabelFontFace: FONT, dataLabelFontSize: 9,
    });
  }

  addFooter(slide, index + 1, total);
}

const total = spec.slides.length;
spec.slides.forEach((item, index) => {
  if (!item || typeof item !== 'object') fail(`第 ${index + 1} 页不是对象`);
  const slide = pptx.addSlide();
  if (index === 0) addCover(slide, item, total);
  else addContent(slide, item, index, total);
  const notes = text(item.notes, 800);
  if (notes) slide.addNotes(notes);
});

await pptx.writeFile({ fileName: outFile });
// 供 worker/agent 核对：实际写入路径与页数
console.log(JSON.stringify({ ok: true, file: outFile, slides: total }));
