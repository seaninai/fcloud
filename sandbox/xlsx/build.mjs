#!/usr/bin/env node
// fcloud 沙箱内的 XLSX 生成器：读一份 JSON spec，用 exceljs 生成格式化的 .xlsx。
//
// 为什么提供这个 helper（而不是让模型直接写 exceljs 代码）：
//   - exceljs 没有图表 API，模型为了加一张柱状图会手写 ~100 行 chart XML + zip 注入，
//     每次都写、每次都可能写错，而且 16–21KB 的脚本会留在上下文里被后续每轮重发；
//   - 表头 / 冻结 / 列宽 / 数字格式 / 合计 / 条件格式这些定型工作由本文件保证，
//     模型只负责「每张表有哪些列、哪些行、哪些公式、要什么图」；
//   - 产物仍然是真实的 .xlsx（本文件就是用 exceljs + OOXML 生成的），不是 CSV 改名。
//
// 用法：
//   node /opt/xlsx/build.mjs /workspace/sheet.json "/workspace/dist/月度销售报表.xlsx"
//
// spec 形状见 worker 的 XLSX_SYSTEM_PROMPT；核心字段：
//   { "sheets": [{ "name", "title?", "columns": [{ header, width?, format?, formula? }],
//                  "rows": [[...]], "totals"? : { label, formulas }, "rules"? : [...] }],
//     "charts": [{ "sheet", "type", "title?", "categories", "series", "anchor?", "width?", "height?" }] }
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';

const DIST = '/workspace/dist';
const FONT = 'Noto Sans CJK SC';
const MAX_SHEETS = 8;
const MAX_COLUMNS = 30;
const MAX_ROWS = 2000;
const MAX_CELL_CHARS = 500;
const DEFAULT_ACCENT = '1F4E79';

const FORMATS = {
  text: '@',
  int: '#,##0',
  number: '#,##0.00',
  currency: '¥#,##0.00',
  percent: '0.0%',
  date: 'yyyy-mm-dd',
};
const CHART_TYPES = ['bar', 'line', 'pie', 'doughnut'];
const CHART_COLORS = ['1F4E79', 'C55A11', '70AD47', '7030A0', '2E75B6', 'BF9000'];

function fail(message) {
  // process.exit 不保证异步 stdout flush；用同步写 fd，模型每次都能拿到错误 JSON。
  writeFileSync(1, `${JSON.stringify({ ok: false, error: message })}\n`);
  process.exit(1);
}

function output(value) {
  writeFileSync(1, `${JSON.stringify(value)}\n`);
}

function text(value, max = 200) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, max);
}

function isHex(value) {
  return typeof value === 'string' && /^[0-9a-f]{6}$/i.test(value);
}

/** 6 位 hex → ARGB；已带 alpha 的 8 位原样返回。 */
function argb(value, fallback = 'FF000000') {
  if (typeof value !== 'string') return fallback;
  const s = value.trim().replace(/^#/, '').toUpperCase();
  if (/^[0-9A-F]{8}$/.test(s)) return s;
  if (/^[0-9A-F]{6}$/.test(s)) return `FF${s}`;
  return fallback;
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** 列号（1 基）→ 字母：1→A，27→AA。 */
function colLetter(n) {
  let s = '';
  let value = n;
  while (value > 0) {
    const m = (value - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    value = Math.floor((value - 1) / 26);
  }
  return s;
}

/** A1 地址 → { col: 0 基, row: 0 基 }。 */
function parseCell(ref) {
  const m = /^([A-Z]{1,3})([1-9]\d*)$/i.exec(String(ref ?? '').trim());
  if (!m) return null;
  let col = 0;
  for (const ch of m[1].toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { col: col - 1, row: Number(m[2]) - 1 };
}

function sanitizeBase(name) {
  const raw = text(name, 160) || '表格';
  return raw.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+$/, '表格').slice(0, 120) || '表格';
}

/** 显示宽度：中文/全角按 2 个字符算。 */
function displayWidth(value) {
  let width = 0;
  for (const ch of String(value ?? '')) {
    width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  }
  return width;
}

function parseSpec(path) {
  let spec;
  try {
    spec = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(`读不了 JSON spec：${error.message}`);
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) fail('spec 必须是 JSON 对象');
  if (!Array.isArray(spec.sheets) || spec.sheets.length === 0) fail('spec.sheets 必须是非空数组');
  if (spec.sheets.length > MAX_SHEETS) fail(`工作表最多 ${MAX_SHEETS} 个；请合并或拆成多个文件`);
  let totalRows = 0;
  for (const [index, sheet] of spec.sheets.entries()) {
    const where = `第 ${index + 1} 个工作表`;
    if (!sheet || typeof sheet !== 'object') fail(`${where}不是对象`);
    const sheetName = text(sheet.name, 120);
    if (!sheetName) fail(`${where}缺少 name`);
    // Excel 的工作表名限制：≤31 字符，不能含 * ? : \ / [ ]，首尾不能是单引号，History 保留。
    // 不在这里拦住的话，exceljs 会静默截断（图表按原名找不到工作表）或直接抛异常。
    if (sheetName.length > 31) fail(`${where}的工作表名超过 31 个字符（Excel 限制）：${sheetName}`);
    if (/[*?:\\/\[\]]/.test(sheetName)) fail(`${where}的工作表名不能含 * ? : \\ / [ ]：${sheetName}`);
    if (/^'|'$/.test(sheetName)) fail(`${where}的工作表名首尾不能是单引号：${sheetName}`);
    if (sheetName.toLowerCase() === 'history') fail(`${where}的工作表名不能是 History（Excel 保留名）`);
    if (!Array.isArray(sheet.columns) || sheet.columns.length === 0) fail(`${where} columns 必须是非空数组`);
    if (sheet.columns.length > MAX_COLUMNS) fail(`${where} 超过 ${MAX_COLUMNS} 列；请拆表`);
    const headers = new Set();
    for (const [ci, column] of sheet.columns.entries()) {
      if (!column || typeof column !== 'object') fail(`${where}第 ${ci + 1} 列不是对象`);
      const header = text(column.header, 60);
      if (!header) fail(`${where}第 ${ci + 1} 列缺少 header`);
      if (headers.has(header)) fail(`${where}的表头「${header}」重复；公式按表头定位，不能重名`);
      headers.add(header);
      if (column.format !== undefined && !FORMATS[column.format]) {
        fail(`${where}第 ${ci + 1} 列 format 不支持：${column.format}（可选 text/int/number/currency/percent/date）`);
      }
      if (column.formula !== undefined && typeof column.formula !== 'string') fail(`${where}第 ${ci + 1} 列 formula 必须是字符串`);
    }
    if (!Array.isArray(sheet.rows)) fail(`${where} rows 必须是数组`);
    totalRows += sheet.rows.length;
    for (const [ri, row] of sheet.rows.entries()) {
      if (!Array.isArray(row)) fail(`${where}第 ${ri + 1} 行必须是数组（按 columns 顺序给值）`);
      if (row.length > sheet.columns.length) fail(`${where}第 ${ri + 1} 行比 columns 多 ${row.length - sheet.columns.length} 个值`);
    }
    if (sheet.totals !== undefined) {
      if (!sheet.totals || typeof sheet.totals !== 'object') fail(`${where} totals 必须是对象`);
      if (sheet.rows.length === 0) fail(`${where} 没有数据行，不能做合计`);
      if (sheet.totals.formulas !== undefined && (!sheet.totals.formulas || typeof sheet.totals.formulas !== 'object' || Array.isArray(sheet.totals.formulas))) {
        fail(`${where} totals.formulas 必须是以表头为键的对象`);
      }
    }
    if (sheet.rules !== undefined) {
      if (!Array.isArray(sheet.rules)) fail(`${where} rules 必须是数组`);
      for (const [ri, rule] of sheet.rules.entries()) {
        if (!rule || typeof rule !== 'object') fail(`${where}第 ${ri + 1} 条规则不是对象`);
        if (!/^\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?$/i.test(text(rule.range, 40))) fail(`${where}第 ${ri + 1} 条规则的 range 不合法（例：D2:D31）`);
        const formula = text(rule.formula, 300).replace(/^=/, '');
        if (!formula) fail(`${where}第 ${ri + 1} 条规则缺少 formula（例：$D2>$B2）`);
      }
    }
  }
  if (totalRows > MAX_ROWS) fail(`总数据行超过 ${MAX_ROWS}，请精简`);
  if (spec.charts !== undefined && !Array.isArray(spec.charts)) fail('spec.charts 必须是数组');
  const chartSheets = new Set();
  for (const [index, chart] of (spec.charts ?? []).entries()) {
    const where = `第 ${index + 1} 张图表`;
    if (!chart || typeof chart !== 'object') fail(`${where}不是对象`);
    if (!CHART_TYPES.includes(String(chart.type ?? '').toLowerCase())) fail(`${where} type 只支持 ${CHART_TYPES.join(' / ')}`);
    const sheetName = text(chart.sheet, 120);
    if (!sheetName) fail(`${where}缺少 sheet`);
    if (!spec.sheets.some((sheet) => text(sheet.name, 120).toLowerCase() === sheetName.toLowerCase())) {
      fail(`${where}引用了不存在的工作表「${sheetName}」`);
    }
    if (chartSheets.has(sheetName.toLowerCase())) fail(`工作表「${sheetName}」有多张图表；一张表最多放一张，请拆到别的表`);
    chartSheets.add(sheetName.toLowerCase());
    if (!Array.isArray(chart.series) || chart.series.length === 0) fail(`${where} series 必须是非空数组`);
    const type = String(chart.type ?? '').toLowerCase();
    if ((type === 'pie' || type === 'doughnut') && chart.series.length > 1) fail(`${where}饼图只能有一个系列`);
    if (chart.categories === undefined) fail(`${where}缺少 categories`);
    const anchor = text(chart.anchor, 10) ? parseCell(chart.anchor) : null;
    if (text(chart.anchor, 10) && !anchor) fail(`${where} anchor 不是合法单元格（例：E2）`);
    if (anchor && (anchor.col >= 16_384 || anchor.row >= 1_048_576)) fail(`${where} anchor 超出 Excel 网格范围`);
  }
  return spec;
}

// ---------------------------------------------------------------- 工作表

const THIN_BORDER = { style: 'thin', color: { argb: 'FFD9E1EA' } };
const BORDER = { top: THIN_BORDER, left: THIN_BORDER, bottom: THIN_BORDER, right: THIN_BORDER };

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function findColumnIndex(columns, header) {
  const key = text(header, 60);
  return columns.findIndex((column) => text(column.header, 60) === key);
}

/**
 * 公式占位符：
 *   {列名}  → 同行该列单元格（mode=cell）或整列数据区（mode=range）
 *   {row}   → 当前行号
 * 公式正文不带开头的 `=`（exceljs 要求）。
 */
function substituteFormula(formula, ctx) {
  const body = text(formula, 1000).replace(/^=/, '');
  if (!body) fail('公式为空');
  return body.replace(/\{([^{}]+)\}/g, (_, raw) => {
    const name = raw.trim();
    if (name === 'row') return String(ctx.row);
    const index = findColumnIndex(ctx.columns, name);
    if (index < 0) fail(`公式引用了不存在的列「${name}」：${body.slice(0, 120)}`);
    const letter = colLetter(index + 1);
    if (ctx.mode === 'range') return `$${letter}$${ctx.dataFirst}:$${letter}$${ctx.dataLast}`;
    return `${letter}${ctx.row}`;
  });
}

function parseDateValue(value) {
  if (value instanceof Date) return value;
  if (typeof value === 'string') {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (m) return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  }
  return null;
}

function numericValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value.trim());
  return null;
}

function setCellValue(cell, value, column, rowNumber, columns) {
  if (value === null || value === undefined || value === '') {
    if (column.formula) {
      cell.value = { formula: substituteFormula(column.formula, { row: rowNumber, columns, mode: 'cell' }) };
    } else {
      cell.value = null;
    }
  } else if (typeof value === 'string' && value.trim().startsWith('=')) {
    cell.value = { formula: substituteFormula(value, { row: rowNumber, columns, mode: 'cell' }) };
  } else if (column.format === 'date') {
    const date = parseDateValue(value);
    cell.value = date ?? text(value, MAX_CELL_CHARS);
  } else if (['int', 'number', 'currency', 'percent'].includes(column.format)) {
    const number = numericValue(value);
    cell.value = number ?? text(value, MAX_CELL_CHARS);
  } else if (typeof value === 'number') {
    cell.value = value;
  } else {
    cell.value = text(value, MAX_CELL_CHARS);
  }
  if (column.format) cell.numFmt = FORMATS[column.format];
}

function estimateWidth(column, rows, columnIndex) {
  const formatMin = column.format === 'currency' ? 16
    : column.format === 'number' ? 13
      : column.format === 'percent' ? 10
        : column.format === 'int' ? 9
          : 8;
  const explicit = Number(column.width);
  if (Number.isFinite(explicit) && explicit > 0) return clamp(Math.max(Math.round(explicit), formatMin), 6, 40);
  let width = Math.max(displayWidth(text(column.header, 60)), formatMin - 3);
  for (const row of rows.slice(0, 80)) {
    width = Math.max(width, displayWidth(row[columnIndex] ?? ''));
  }
  return clamp(width + 3, formatMin, 40);
}

/**
 * 建一张工作表：标题行（可选）→ 表头 → 数据 → 合计。
 * 返回行号信息，图表引用时也用得到。
 */
function buildSheet(workbook, sheetSpec, accent) {
  const columns = sheetSpec.columns;
  const columnCount = columns.length;
  const rows = sheetSpec.rows;
  const name = text(sheetSpec.name, 120);
  const worksheet = workbook.addWorksheet(name, {
    properties: { defaultRowHeight: 18 },
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  for (let i = 1; i <= columnCount; i += 1) {
    worksheet.getColumn(i).width = estimateWidth(columns[i - 1], rows, i - 1);
  }

  let headerRow = 1;
  if (text(sheetSpec.title, 200)) {
    headerRow = 2;
    worksheet.mergeCells(1, 1, 1, columnCount);
    const title = worksheet.getCell(1, 1);
    title.value = text(sheetSpec.title, 200);
    title.font = { name: FONT, size: 14, bold: true, color: { argb: argb(accent) } };
    title.alignment = { vertical: 'middle', horizontal: 'left' };
    worksheet.getRow(1).height = 28;
  }

  const headerFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: argb(accent) } };
  for (let i = 1; i <= columnCount; i += 1) {
    const cell = worksheet.getCell(headerRow, i);
    cell.value = text(columns[i - 1].header, 60);
    cell.font = { name: FONT, size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = headerFill;
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: false };
    cell.border = BORDER;
  }
  worksheet.getRow(headerRow).height = 22;

  const firstDataRow = headerRow + 1;
  rows.forEach((row, rowIndex) => {
    const rowNumber = firstDataRow + rowIndex;
    worksheet.getRow(rowNumber).height = 18;
    for (let i = 1; i <= columnCount; i += 1) {
      const cell = worksheet.getCell(rowNumber, i);
      const column = columns[i - 1];
      setCellValue(cell, row[i - 1], column, rowNumber, columns);
      cell.font = { name: FONT, size: 10, color: { argb: 'FF222222' } };
      cell.alignment = {
        vertical: 'middle',
        horizontal: ['int', 'number', 'currency', 'percent'].includes(column.format) ? 'right' : 'left',
      };
      cell.border = BORDER;
      if (rowIndex % 2 === 1) {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF7F9FC' } };
      }
    }
  });
  const lastDataRow = firstDataRow + rows.length - 1;

  if (rows.length > 0) {
    worksheet.autoFilter = {
      from: { row: headerRow, column: 1 },
      to: { row: lastDataRow, column: columnCount },
    };
  }

  let totalsRow = 0;
  if (sheetSpec.totals) {
    totalsRow = lastDataRow + 1;
    const label = text(sheetSpec.totals.label, 60) || '合计';
    const labelCell = worksheet.getCell(totalsRow, 1);
    labelCell.value = label;
    labelCell.font = { name: FONT, size: 11, bold: true, color: { argb: 'FF1A1A1A' } };
    labelCell.alignment = { vertical: 'middle', horizontal: 'left' };
    const formulas = sheetSpec.totals.formulas ?? {};
    for (const [header, raw] of Object.entries(formulas)) {
      const index = findColumnIndex(columns, header);
      if (index < 0) fail(`合计公式引用了不存在的列「${header}」`);
      const cell = worksheet.getCell(totalsRow, index + 1);
      const column = columns[index];
      if (typeof raw === 'string' && raw.trim().startsWith('=')) {
        cell.value = {
          formula: substituteFormula(raw, {
            row: totalsRow,
            columns,
            mode: 'range',
            dataFirst: firstDataRow,
            dataLast: lastDataRow,
          }),
        };
      } else {
        cell.value = raw === null || raw === undefined ? null : raw;
      }
      if (column.format) cell.numFmt = FORMATS[column.format];
      cell.font = { name: FONT, size: 11, bold: true, color: { argb: 'FF1A1A1A' } };
      cell.alignment = {
        vertical: 'middle',
        horizontal: ['int', 'number', 'currency', 'percent'].includes(column.format) ? 'right' : 'left',
      };
    }
    for (let i = 1; i <= columnCount; i += 1) {
      const cell = worksheet.getCell(totalsRow, i);
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEAF1F8' } };
      cell.border = { ...BORDER, top: { style: 'medium', color: { argb: argb(accent) } } };
    }
  }

  for (const [ruleIndex, rule] of (sheetSpec.rules ?? []).entries()) {
    const style = {};
    if (rule.fontColor) style.font = { color: { argb: argb(rule.fontColor) }, ...(rule.bold ? { bold: true } : {}) };
    if (rule.fill) style.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: argb(rule.fill) } };
    worksheet.addConditionalFormatting({
      ref: text(rule.range, 40),
      rules: [{
        type: 'expression',
        formulae: [text(rule.formula, 300).replace(/^=/, '')],
        priority: ruleIndex + 1,
        style,
      }],
    });
  }

  // 冻结表头（标题行也一起冻结）；行数少时冻结整张表没有意义，仍按表头来。
  worksheet.views = [{ state: 'frozen', ySplit: headerRow }];

  return { worksheet, name: worksheet.name, headerRow, firstDataRow, lastDataRow, totalsRow };
}

// ---------------------------------------------------------------- 图表

/** `A2:A5` / `'销售明细'!A2:A5` → { sheet, range: '$A$2:$A$5' }。 */
function splitChartRef(ref, defaultSheet) {
  const raw = text(ref, 240);
  const bang = raw.lastIndexOf('!');
  let sheet = defaultSheet;
  let range = raw;
  if (bang >= 0) {
    sheet = raw.slice(0, bang).trim().replace(/^'/, '').replace(/'$/, '').replace(/''/g, "'");
    range = raw.slice(bang + 1);
  }
  const m = /^\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?$/i.exec(range.trim());
  if (!m) fail(`图表引用不是合法区域：${raw}（例：A2:A5 或 '销售明细'!A2:A5）`);
  const start = `$${m[1].toUpperCase()}$${m[2]}`;
  return { sheet, range: m[3] ? `${start}:$${m[3].toUpperCase()}$${m[4]}` : start };
}

function sheetFormula(sheet, range) {
  return `'${String(sheet).replace(/'/g, "''")}'!${range}`;
}

/**
 * 图表区域里的 {first} / {last} 替换成该表的数据首行/末行。
 * 有标题行时数据从第 3 行开始，写死 A2:A5 很容易把表头算进分类里；
 * 用 {first}/{last} 既短又不会数错。支持跨表：'销售明细'!A{first}:A{last}。
 */
function resolveRangePlaceholders(ref, defaultSheet, infoMap) {
  if (typeof ref !== 'string' || !/\{(first|last)\}/.test(ref)) return ref;
  const bang = ref.lastIndexOf('!');
  const sheetName = bang >= 0
    ? ref.slice(0, bang).trim().replace(/^'/, '').replace(/'$/, '').replace(/''/g, "'")
    : defaultSheet;
  const info = infoMap.get(sheetName) ?? infoMap.get(sheetName.toLowerCase());
  if (!info) fail(`图表引用里的工作表「${sheetName}」不存在`);
  if (info.lastDataRow < info.firstDataRow) fail(`工作表「${sheetName}」没有数据行，不能放图表`);
  return ref
    .replace(/\{first\}/g, String(info.firstDataRow))
    .replace(/\{last\}/g, String(info.lastDataRow));
}

function catXml(chart, sheet) {
  if (Array.isArray(chart.categories)) {
    const values = chart.categories.map((value) => text(value, 80));
    if (values.length === 0) fail('图表 categories 不能是空数组');
    const points = values.map((value, index) => `<c:pt idx="${index}"><c:v>${xmlEscape(value)}</c:v></c:pt>`).join('');
    return `<c:strLit><c:ptCount val="${values.length}"/>${points}</c:strLit>`;
  }
  const { sheet: catSheet, range } = splitChartRef(chart.categories, sheet);
  return `<c:strRef><c:f>${xmlEscape(sheetFormula(catSheet, range))}</c:f></c:strRef>`;
}

function valXml(series, sheet) {
  if (Array.isArray(series.values)) {
    const values = series.values.map((value) => {
      const number = Number(value);
      if (!Number.isFinite(number)) fail(`图表系列「${series.name ?? ''}」的 values 必须是数字`);
      return number;
    });
    if (values.length === 0) fail('图表 series.values 不能是空数组');
    const points = values.map((value, index) => `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`).join('');
    return `<c:numLit><c:formatCode>General</c:formatCode><c:ptCount val="${values.length}"/>${points}</c:numLit>`;
  }
  const { sheet: valueSheet, range } = splitChartRef(series.values, sheet);
  return `<c:numRef><c:f>${xmlEscape(sheetFormula(valueSheet, range))}</c:f></c:numRef>`;
}

function dataLabels(kind, showValues) {
  const pie = kind === 'pie' || kind === 'doughnut';
  return [
    '<c:dLbls><c:spPr><a:noFill/></c:spPr>',
    '<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900"/></a:pPr><a:endParaRPr lang="zh-CN"/></a:p></c:txPr>',
    '<c:showLegendKey val="0"/>',
    `<c:showVal val="${pie ? 0 : showValues ? 1 : 0}"/>`,
    '<c:showCatName val="0"/><c:showSerName val="0"/>',
    `<c:showPercent val="${pie ? 1 : 0}"/>`,
    '<c:showBubbleSize val="0"/></c:dLbls>',
  ].join('');
}

function seriesXml(chart, kind, sheet, chartIndex, accent) {
  // 第一个系列用 spec 的 theme.accent，其余用固定调色板，保证和表头同色系。
  const palette = [accent, ...CHART_COLORS.slice(1)];
  // 折线图 4 个系列 × 12 个点时，数值标签会糊成一片；只给单系列柱状图显示数值。
  const showValues = kind === 'bar' && chart.series.length === 1;
  const seriesList = chart.series.map((series, index) => {
    if (!series || typeof series !== 'object') fail(`第 ${chartIndex + 1} 张图表第 ${index + 1} 个系列不是对象`);
    if (series.values === undefined) fail(`第 ${chartIndex + 1} 张图表第 ${index + 1} 个系列缺少 values`);
    if (Array.isArray(chart.categories) && Array.isArray(series.values) && chart.categories.length !== series.values.length) {
      fail(`第 ${chartIndex + 1} 张图表的 categories 与第 ${index + 1} 个系列长度不一致`);
    }
    const name = text(series.name, 60) || `系列${index + 1}`;
    const color = palette[(chartIndex + index) % palette.length] ?? accent;
    // 折线图的系列样式必须是"有颜色的线"，不能套柱状图那套 noFill（会只剩点、没有线）。
    // 饼图/环形图不写 spPr，交给 varyColors 用主题色分片；柱状图用实心填充。
    const seriesShape = kind === 'line'
      ? `<c:spPr><a:ln w="28575"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:ln></c:spPr>`
      : kind === 'pie' || kind === 'doughnut'
        ? ''
        : `<c:spPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr>`;
    // invertIfNegative 只属于柱状图系列；折线/饼图带上它，Excel 打开时可能提示修复。
    const invert = kind === 'bar' ? '<c:invertIfNegative val="0"/>' : '';
    const marker = kind === 'line'
      ? `<c:marker><c:symbol val="circle"/><c:size val="5"/>`
        + `<c:spPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:ln><a:noFill/></a:ln></c:spPr></c:marker>`
      : '';
    return [
      `<c:ser><c:idx val="${index}"/><c:order val="${index}"/>`,
      `<c:tx><c:v>${xmlEscape(name)}</c:v></c:tx>`,
      seriesShape,
      invert,
      marker,
      dataLabels(kind, showValues),
      `<c:cat>${catXml(chart, sheet)}</c:cat>`,
      `<c:val>${valXml(series, sheet)}</c:val>`,
      '</c:ser>',
    ].join('');
  });
  return seriesList.join('');
}

function axesXml(id1, id2) {
  return [
    '<c:catAx><c:axId val="' + id1 + '"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/>',
    '<c:axPos val="b"/><c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="out"/><c:minorTickMark val="none"/>',
    '<c:tickLblPos val="nextTo"/><c:spPr><a:ln w="9525"><a:solidFill><a:srgbClr val="BFBFBF"/></a:solidFill></a:ln></c:spPr>',
    '<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900"/></a:pPr><a:endParaRPr lang="zh-CN"/></a:p></c:txPr>',
    `<c:crossAx val="${id2}"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>`,
    '<c:valAx><c:axId val="' + id2 + '"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/>',
    '<c:axPos val="l"/><c:majorGridlines/><c:numFmt formatCode="#,##0" sourceLinked="0"/><c:majorTickMark val="out"/><c:minorTickMark val="none"/>',
    '<c:tickLblPos val="nextTo"/><c:spPr><a:ln w="9525"><a:solidFill><a:srgbClr val="BFBFBF"/></a:solidFill></a:ln></c:spPr>',
    '<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900"/></a:pPr><a:endParaRPr lang="zh-CN"/></a:p></c:txPr>',
    `<c:crossAx val="${id1}"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>`,
  ].join('');
}

function buildChartXml(chart, chartIndex, accent = DEFAULT_ACCENT) {
  const kind = String(chart.type).toLowerCase();
  const sheet = text(chart.sheet, 120);
  const id1 = 60_000_000 + chartIndex * 10 + 1;
  const id2 = id1 + 1;
  const series = seriesXml(chart, kind, sheet, chartIndex, accent);
  const title = text(chart.title, 120);
  const titleXml = title
    ? '<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1200" b="1"/></a:pPr>'
      + `<a:r><a:rPr lang="zh-CN" sz="1200" b="1"/><a:t>${xmlEscape(title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`
    : '';

  let plotArea;
  if (kind === 'pie') {
    plotArea = `<c:pieChart><c:varyColors val="1"/>${series}<c:firstSliceAng val="0"/></c:pieChart>`;
  } else if (kind === 'doughnut') {
    plotArea = `<c:doughnutChart><c:varyColors val="1"/>${series}<c:holeSize val="50"/></c:doughnutChart>`;
  } else if (kind === 'line') {
    plotArea = `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}`
      + `<c:marker val="1"/><c:axId val="${id1}"/><c:axId val="${id2}"/></c:lineChart>${axesXml(id1, id2)}`;
  } else {
    plotArea = `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series}`
      + `<c:gapWidth val="80"/><c:overlap val="-20"/><c:axId val="${id1}"/><c:axId val="${id2}"/></c:barChart>${axesXml(id1, id2)}`;
  }

  const legend = chart.series.length > 1 || kind === 'pie' || kind === 'doughnut'
    ? '<c:legend><c:legendPos val="b"/><c:overlay val="0"/><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900"/></a:pPr><a:endParaRPr lang="zh-CN"/></a:p></c:txPr></c:legend>'
    : '';

  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" '
    + 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
    + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<c:date1904 val="0"/><c:lang val="zh-CN"/><c:roundedCorners val="0"/>'
    + '<c:chart>'
    + titleXml
    + `<c:autoTitleDeleted val="${title ? 0 : 1}"/>`
    + `<c:plotArea><c:layout/>${plotArea}<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr></c:plotArea>`
    + legend
    + '<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/><c:showDLblsOverMax val="0"/>'
    + '</c:chart></c:chartSpace>';
}

function buildDrawingXml(chart, chartIndex) {
  const from = parseCell(chart.anchor ?? 'E2') ?? { col: 4, row: 1 };
  if (from.col >= 16_384 || from.row >= 1_048_576) fail(`图表 anchor 超出 Excel 网格范围：${chart.anchor}`);
  const width = clamp(Number(chart.width) || 9, 4, 20);
  const height = clamp(Number(chart.height) || 16, 6, 40);
  const toCol = Math.min(from.col + Math.round(width), 16_383);
  const toRow = Math.min(from.row + Math.round(height), 1_048_575);
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" '
    + 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
    + 'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" '
    + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<xdr:twoCellAnchor editAs="oneCell">'
    + `<xdr:from><xdr:col>${from.col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${from.row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>`
    + `<xdr:to><xdr:col>${toCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${toRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>`
    + '<xdr:graphicFrame macro="">'
    + `<xdr:nvGraphicFramePr><xdr:cNvPr id="${chartIndex + 2}" name="图表 ${chartIndex + 1}"/>`
    + '<xdr:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></xdr:cNvGraphicFramePr></xdr:nvGraphicFramePr>'
    + '<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>'
    + '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="rId1"/></a:graphicData></a:graphic>'
    + '</xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>';
}

// ---------------------------------------------------------------- 把图表写进 xlsx

/** 解 XML 实体（workbook.xml 里的表名可能被转义）。 */
function xmlUnescape(value) {
  return String(value)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function attr(tag, name) {
  const m = new RegExp(`${name}="([^"]*)"`).exec(tag);
  return m ? xmlUnescape(m[1]) : '';
}

/**
 * exceljs 本身不支持图表，这里在生成好的 xlsx 上补齐 OOXML 部件：
 *   xl/charts/chartN.xml、xl/drawings/drawingN.xml、drawing rels、sheet rels、
 *   工作表里的 <drawing> 引用、[Content_Types].xml 的 Override。
 */
async function injectCharts(buffer, infos, charts, accent = DEFAULT_ACCENT) {
  const zip = await JSZip.loadAsync(buffer);
  const workbookXml = await zip.file('xl/workbook.xml').async('string');
  const workbookRels = await zip.file('xl/_rels/workbook.xml.rels').async('string');
  const relTargets = {};
  for (const tag of workbookRels.match(/<Relationship\b[^>]*>/g) ?? []) {
    relTargets[attr(tag, 'Id')] = attr(tag, 'Target');
  }
  const sheetFiles = new Map();
  for (const tag of workbookXml.match(/<sheet\b[^>]*>/g) ?? []) {
    const name = attr(tag, 'name');
    const rid = attr(tag, 'r:id');
    let target = relTargets[rid] ?? '';
    target = target.replace(/^\/?xl\//, '').replace(/^\.\//, '');
    if (!target) fail(`找不到工作表「${name}」的文件路径`);
    sheetFiles.set(name, `xl/${target.startsWith('worksheets/') ? target : `worksheets/${target}`}`);
  }
  for (const info of infos) {
    if (!sheetFiles.has(info.name)) fail(`workbook 里找不到工作表「${info.name}」`);
  }

  let contentTypes = await zip.file('[Content_Types].xml').async('string');
  // 同时按原名和小写建索引：Excel 工作表名不区分大小写，图表 spec 可能写成不同大小写。
  const infoMap = new Map();
  for (const info of infos) {
    infoMap.set(info.name, info);
    infoMap.set(info.name.toLowerCase(), info);
  }
  const overrides = [];
  for (const [index, chart] of charts.entries()) {
    const sheetName = text(chart.sheet, 120);
    const sheetInfo = infoMap.get(sheetName) ?? infoMap.get(sheetName.toLowerCase());
    if (!sheetInfo) fail(`图表引用了不存在的工作表「${sheetName}」`);
    const actualSheet = sheetInfo.name;
    const sheetFile = sheetFiles.get(actualSheet);
    if (!sheetFile) fail(`workbook 里找不到工作表「${actualSheet}」`);
    const chartFile = `xl/charts/chart${index + 1}.xml`;
    const drawingFile = `xl/drawings/drawing${index + 1}.xml`;
    const drawingRels = `xl/drawings/_rels/drawing${index + 1}.xml.rels`;

    const resolvedChart = {
      ...chart,
      sheet: actualSheet,
      categories: resolveRangePlaceholders(chart.categories, actualSheet, infoMap),
      series: chart.series.map((series) => ({
        ...series,
        values: resolveRangePlaceholders(series.values, actualSheet, infoMap),
      })),
    };
    zip.file(chartFile, buildChartXml(resolvedChart, index, accent));
    zip.file(drawingFile, buildDrawingXml(chart, index));
    zip.file(drawingRels,
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart${index + 1}.xml"/>`
      + '</Relationships>');

    const sheetRelsPath = sheetFile.replace('worksheets/', 'worksheets/_rels/') + '.rels';
    let sheetRels = zip.file(sheetRelsPath)
      ? await zip.file(sheetRelsPath).async('string')
      : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
    const usedIds = new Set((sheetRels.match(/Id="([^"]+)"/g) ?? []).map((m) => m.slice(4, -1)));
    let next = 1;
    while (usedIds.has(`rId${next}`)) next += 1;
    const drawingRid = `rId${next}`;
    sheetRels = sheetRels.replace('</Relationships>',
      `<Relationship Id="${drawingRid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${index + 1}.xml"/></Relationships>`);
    zip.file(sheetRelsPath, sheetRels);

    let sheetXml = await zip.file(sheetFile).async('string');
    if (!sheetXml.includes('<drawing ')) {
      sheetXml = sheetXml.replace('</worksheet>', `<drawing r:id="${drawingRid}"/></worksheet>`);
      zip.file(sheetFile, sheetXml);
    }

    if (!contentTypes.includes(`PartName="/${chartFile}"`)) {
      overrides.push(`<Override PartName="/${chartFile}" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`);
    }
    if (!contentTypes.includes(`PartName="/${drawingFile}"`)) {
      overrides.push(`<Override PartName="/${drawingFile}" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`);
    }
  }
  if (overrides.length > 0) {
    contentTypes = contentTypes.replace('</Types>', `${overrides.join('')}</Types>`);
    zip.file('[Content_Types].xml', contentTypes);
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// ---------------------------------------------------------------- 入口

const [specPath, outArg] = process.argv.slice(2);
if (!specPath || !outArg) fail('用法：node /opt/xlsx/build.mjs <spec.json> <output.xlsx>');

const spec = parseSpec(specPath);
const sheetNames = new Set();
for (const sheet of spec.sheets) {
  const name = text(sheet.name, 120);
  const key = name.toLowerCase();
  if (sheetNames.has(key)) fail(`工作表名重复（Excel 不区分大小写）：「${name}」`);
  sheetNames.add(key);
}
const outAbs = resolve(outArg);
if (dirname(outAbs) !== resolve(DIST)) fail(`输出必须直接放在 ${DIST} 下`);
if (!outAbs.toLowerCase().endsWith('.xlsx')) fail('输出文件名必须以 .xlsx 结尾');
const outFile = resolve(DIST, `${sanitizeBase(basename(outAbs).replace(/\.xlsx$/i, ''))}.xlsx`);
mkdirSync(DIST, { recursive: true });

const accent = isHex(spec.theme?.accent) ? spec.theme.accent.toUpperCase() : DEFAULT_ACCENT;
const workbook = new ExcelJS.Workbook();
workbook.creator = 'fcloud';
workbook.lastModifiedBy = 'fcloud';
workbook.created = new Date();
workbook.modified = new Date();
// 公式单元格由 exceljs 写成没有缓存值；打开时让 Excel / LibreOffice 重新计算。
workbook.calcProperties.fullCalcOnLoad = true;

const infos = spec.sheets.map((sheet) => buildSheet(workbook, sheet, accent));
const charts = spec.charts ?? [];
let buffer = await workbook.xlsx.writeBuffer();
if (charts.length > 0) buffer = await injectCharts(buffer, infos, charts, accent);
writeFileSync(outFile, buffer);

const totalRows = spec.sheets.reduce((sum, sheet) => sum + sheet.rows.length, 0);
output({
  ok: true,
  file: outFile,
  sheets: infos.length,
  rows: totalRows,
  charts: charts.length,
});
