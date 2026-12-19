// 评测题库用的样例文件生成器（纯 Node，不引新依赖）。
//
// 为什么自己写而不用库：fixtures 要能提交进仓库、任何人 `node scripts/eval/fixtures/gen-fixtures.mjs`
// 一次就能重建；为此装 exceljs / docx 这类生成库不值得（它们还进不了沙箱外的依赖图）。
// 这里用 `node:zlib` 的 deflate 写 PNG，用 ZIP 的**存储（stored，不压缩）**格式写 docx / xlsx —— 两者都是
// 完全合法的格式，LibreOffice / python-docx / openpyxl 都能打开。
//
// 内容是**自造的假数据**（虚构的科目、金额、占位正文），不含任何真实用户信息。
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import zlib from 'node:zlib';

export const FIXTURES_DIR = fileURLToPath(new URL('.', import.meta.url));

// ---------- CRC32：ZIP 头部要校验和 ----------
// Node 22.2+ 才有 zlib.crc32（本仓库 engines >=22）；更老的 22.x 回退到表实现，
// 免得生成器在少数机器上直接报「crc32 不是函数」。
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function tableCrc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const crc32 = typeof zlib.crc32 === 'function'
  ? (buffer) => zlib.crc32(buffer) >>> 0
  : tableCrc32;

// ---------- PNG ----------

/** 一个 RGB 三通道的最小 PNG（宽 x 高，每行 filter 0）。 */
export function makePng(width, height, pixel) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let offset = 0;
  for (let y = 0; y < height; y++) {
    raw[offset++] = 0; // 行过滤器：None
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      raw[offset++] = r;
      raw[offset++] = g;
      raw[offset++] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 位深
  ihdr[9] = 2; // 颜色类型：truecolor
  // compression / filter / interlace 都为 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
}

// ---------- ZIP（stored） ----------

/**
 * 把 [{name, data}] 打成 ZIP。method = 0（stored），不压缩 —— OOXML 只要求是合法 zip。
 * 时间戳固定成 2026-01-01 00:00，保证同样的输入产出**字节一致**的文件（便于 diff）。
 */
export function makeZip(entries) {
  const DOS_TIME = 0; // 00:00:00
  const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // 2026-01-01
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.data);
    const checksum = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // 需要的解压版本
    local.writeUInt16LE(0x0800, 6); // 通用标志：UTF-8 文件名
    local.writeUInt16LE(0, 8); // 方法：stored
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // extra
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // 创建版本
    central.writeUInt16LE(20, 6); // 需要版本
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // 起始磁盘
    central.writeUInt16LE(0, 36); // 内部属性
    central.writeUInt32LE(0, 38); // 外部属性
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + data.length;
  }

  const centralSize = centrals.reduce((sum, buf) => sum + buf.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, ...centrals, eocd]);
}

// ---------- 最小的 docx ----------

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

function wordDocument(paragraphs) {
  const body = paragraphs
    .map(([style, text]) => {
      const styleXml = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : '';
      return `<w:p>${styleXml}<w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
    })
    .join('');
  return `${XML_HEAD}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`;
}

function wordStyles() {
  const heading = (id, size) =>
    `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${id}"/>` +
    `<w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="${size}"/></w:rPr></w:style>`;
  return `${XML_HEAD}<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/>` +
    `<w:rPr><w:sz w:val="21"/></w:rPr></w:style>${heading('Heading1', 32)}</w:styles>`;
}

/** 一份 4 段的假「季度报告」docx（内容全是虚构的占位数据）。 */
export function makeDocx() {
  return makeZip([
    {
      name: '[Content_Types].xml',
      data: `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
        '</Types>',
    },
    {
      name: '_rels/.rels',
      data: `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>',
    },
    {
      name: 'word/_rels/document.xml.rels',
      data: `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '</Relationships>',
    },
    { name: 'word/document.xml', data: wordDocument([
      ['Heading1', '季度工作汇报（样例文件）'],
      ['', '本文件由 fcloud 评测题库生成，用于测试「读附件 + 按模板改写」类任务。'],
      ['', '一、完成情况：假数据，示例三条，仅供评测使用。'],
      ['', '二、下一步：补齐剩余两节，再把结论写成一段话。'],
    ]) },
    { name: 'word/styles.xml', data: wordStyles() },
  ]);
}

// ---------- 最小的 xlsx ----------

const COLUMNS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');

function sheetXml(rows) {
  const body = rows
    .map((cells, rowIndex) => {
      const r = rowIndex + 1;
      const cellsXml = cells.map((cell, colIndex) => {
        if (cell === null || cell === undefined) return '';
        const ref = `${COLUMNS[colIndex]}${r}`;
        if (typeof cell === 'number') return `<c r="${ref}"><v>${cell}</v></c>`;
        if (typeof cell === 'object' && 'formula' in cell) {
          return `<c r="${ref}"><f>${escapeXml(cell.formula)}</f></c>`;
        }
        return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(String(cell))}</t></is></c>`;
      }).join('');
      return `<row r="${r}">${cellsXml}</row>`;
    })
    .join('');
  return `${XML_HEAD}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetData>${body}</sheetData></worksheet>`;
}

/** 一张 4 列、含一行 SUM 公式的假开支表（数字是编的）。 */
export function makeXlsx() {
  return makeZip([
    {
      name: '[Content_Types].xml',
      data: `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '</Types>',
    },
    {
      name: '_rels/.rels',
      data: `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>',
    },
    {
      name: 'xl/workbook.xml',
      data: `${XML_HEAD}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="开支" sheetId="1" r:id="rId1"/></sheets></workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '</Relationships>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: sheetXml([
        ['月份', '餐饮', '交通', '合计'],
        ['一月', 1200, 300, { formula: 'SUM(B2:C2)' }],
        ['二月', 980, 260, { formula: 'SUM(B3:C3)' }],
        ['三月', 1430, 410, { formula: 'SUM(B4:C4)' }],
      ]),
    },
  ]);
}

function escapeXml(text) {
  return text.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
}

// ---------- 落盘 ----------

/**
 * 生成题库要用的 fixture（已存在时**覆盖**，保证内容与生成器一致）。
 * 返回绝对路径清单，供 cases.json 的 attachments 使用。
 */
export async function generateFixtures(dir = FIXTURES_DIR) {
  await mkdir(dir, { recursive: true });
  const files = {
    'sample-image.png': makePng(32, 32, (x, y) => [
      // 左下到右上的暖色渐变：主色偏橙，方便「看图配色」这类题有稳定答案
      220 + Math.round((32 - y) * 1),
      90 + Math.round(x * 4),
      40 + Math.round(y * 2),
    ]),
    // 2026-12 多轮连续传图用：左半青（#0F766E）、右半紫（#7C3AED）的双色图。
    // 两张图颜色完全不同，模型必须同时看两张才能答对「结合两张图的颜色」。
    'sample-accent.png': makePng(32, 32, (x) => (x < 16 ? [15, 118, 110] : [124, 58, 237])),
    'sample-report.docx': makeDocx(),
    'sample-sheet.xlsx': makeXlsx(),
  };
  const paths = [];
  for (const [name, data] of Object.entries(files)) {
    const path = join(dir, name);
    await writeFile(path, data);
    paths.push(path);
  }
  return paths;
}

// 直接执行时生成；被 import 时只导出函数。
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const paths = await generateFixtures();
  console.log(`生成了 ${paths.length} 个样例文件：`);
  for (const path of paths) console.log(`  ${path}`);
}
