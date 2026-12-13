// 附件转文字（3.7.0）：让聊天模型能「看」用户上传的文档，而不只是图片。
//
// 支持：
//   - 纯文本类（txt / md / csv / json）：按 UTF-8 解码，失败再按 GB18030（Windows 记事本常见）；
//   - docx / xlsx / pptx：本质是 zip 里的 XML。这里自带一个最小 zip 读取器（node:zlib 解 deflate），
//     不引第三方库，只抽文字：Word 按段落、Excel 按行（制表符分列）、PPT 按页；
//   - PDF：用 unpdf（pdf.js 的无依赖打包），只取文字层，扫描件（纯图片）会拿到空文本；
//   - zip：只列出里面的文件名（不解压内容，内容交给任务去处理）。
// 不支持：旧版 doc / xls / ppt（二进制格式）、音视频 —— 调用方会如实告诉模型「没读到」。
//
// 资源边界（api 容器只有 256Mi，见 k8s/21-api.yaml）：
//   - 调用方先按 FILE_TEXT_MAX_BYTES 拒绝大文件，这里只处理内存里的一份字节；
//   - PDF 最多读前 PDF_MAX_PAGES 页；zip 条目解压后超过 ZIP_ENTRY_MAX_BYTES 的跳过（防 zip 炸弹）；
//   - 输出文字截到 maxChars，并返回 truncated 让模型知道「只看到了一部分」。
import { inflateRawSync } from 'node:zlib';

/** 超过这个大小的文件不在聊天侧解析（下载 + 解析都在 api 进程内存里做）。 */
export const FILE_TEXT_MAX_BYTES = 10 * 1024 * 1024;
/** PDF 最多读多少页。 */
export const PDF_MAX_PAGES = 60;
/** zip 里单个 XML 解压后的上限（正常 docx 的 document.xml 远小于这个）。 */
export const ZIP_ENTRY_MAX_BYTES = 30 * 1024 * 1024;

export type FileTextResult =
  | { ok: true; text: string; truncated: boolean; kind: string; /** PDF 的总页数（3.9.0：决定能不能把原文件直接发给模型）。 */ pages?: number }
  | { ok: false; reason: 'unsupported' | 'unreadable' | 'empty'; pages?: number };

const EXT = (name: string): string => (name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '');

const TEXT_TYPES = new Set(['text/plain', 'text/markdown', 'text/csv', 'application/json']);
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

/** 这个类型/文件名在聊天侧能不能转文字（调用方据此决定要不要去下载）。 */
export function canExtractText(contentType: string, name: string): boolean {
  const ext = EXT(name);
  return TEXT_TYPES.has(contentType)
    || ['txt', 'md', 'markdown', 'csv', 'json'].includes(ext)
    || [DOCX, XLSX, PPTX, 'application/pdf', 'application/zip'].includes(contentType)
    || ['docx', 'xlsx', 'pptx', 'pdf', 'zip'].includes(ext);
}

/** 文本解码：UTF-8（去 BOM）→ 不合法时退到 GB18030。 */
export function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, '');
  } catch {
    try {
      return new TextDecoder('gb18030').decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }
}

// ---------- 最小 zip 读取器 ----------

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

/** 读中央目录（只支持非 zip64、非加密；Office 文件都满足）。坏文件返回 null。 */
export function readZipEntries(buf: Buffer): ZipEntry[] | null {
  // End of central directory：从尾部往前找签名 0x06054b50（注释最长 64KB）
  const min = Math.max(0, buf.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return null;
    const flags = buf.readUInt16LE(p + 8);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const nameBytes = buf.subarray(p + 46, p + 46 + nameLen);
    // bit 11 = UTF-8 文件名；否则多半是 GBK（Windows 自带压缩）
    const name = flags & 0x800 ? nameBytes.toString('utf8') : decodeText(nameBytes);
    entries.push({
      name,
      method: buf.readUInt16LE(p + 10),
      compressedSize: buf.readUInt32LE(p + 20),
      size: buf.readUInt32LE(p + 24),
      localOffset: buf.readUInt32LE(p + 42),
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** 解出一个条目（只支持 store / deflate）。超限、损坏返回 null。 */
export function readZipEntry(buf: Buffer, entry: ZipEntry): Buffer | null {
  if (entry.size > ZIP_ENTRY_MAX_BYTES) return null;
  const p = entry.localOffset;
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== 0x04034b50) return null;
  const start = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28);
  const data = buf.subarray(start, start + entry.compressedSize);
  try {
    if (entry.method === 0) return Buffer.from(data);
    if (entry.method === 8) return inflateRawSync(data, { maxOutputLength: ZIP_ENTRY_MAX_BYTES });
  } catch {
    return null;
  }
  return null;
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return XML_ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Word：每个 <w:p> 一段，<w:t> 是文字，<w:tab/> 换成制表符。 */
export function docxText(xml: string): string {
  const paras: string[] = [];
  for (const p of xml.split(/<\/w:p>/)) {
    let line = '';
    for (const m of p.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br\/>/g)) {
      if (m[0] === '<w:tab/>') line += '\t';
      else if (m[0] === '<w:br/>') line += '\n';
      else line += decodeXml(m[1] ?? '');
    }
    if (line.trim()) paras.push(line);
  }
  return paras.join('\n');
}

/** 「A1」→ 列号 0。 */
const colIndex = (ref: string): number => {
  const letters = ref.replace(/\d+$/, '');
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};

/** Excel 共享字符串表：每个 <si> 一条（可能由多个 <t> 拼成）。 */
export function xlsxSharedStrings(xml: string): string[] {
  return [...xml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    [...(m[1] ?? '').matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((t) => decodeXml(t[1] ?? '')).join(''));
}

/** Excel 一张表：每行一行，单元格用制表符分开（按列号补空位）。 */
export function xlsxSheetText(xml: string, shared: string[]): string {
  const rows: string[] = [];
  for (const row of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = [];
    for (const c of (row[1] ?? '').matchAll(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1] ?? '';
      const body = c[2] ?? '';
      const ref = attrs.match(/\br="([A-Z]+\d+)"/)?.[1];
      const type = attrs.match(/\bt="(\w+)"/)?.[1];
      let value = '';
      if (type === 's') value = shared[Number(body.match(/<v>([^<]*)<\/v>/)?.[1] ?? -1)] ?? '';
      else if (type === 'inlineStr') value = [...body.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map((t) => decodeXml(t[1] ?? '')).join('');
      else value = decodeXml(body.match(/<v>([^<]*)<\/v>/)?.[1] ?? '');
      const idx = ref ? colIndex(ref) : cells.length;
      while (cells.length < idx) cells.push('');
      cells[idx] = value.replace(/[\t\n]/g, ' ');
    }
    if (cells.some((v) => v !== '')) rows.push(cells.join('\t'));
  }
  return rows.join('\n');
}

/** PPT 一页：所有 <a:t>，按 <a:p> 分行。 */
export function pptxSlideText(xml: string): string {
  return xml.split(/<\/a:p>/)
    .map((p) => [...p.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((m) => decodeXml(m[1] ?? '')).join(''))
    .filter((s) => s.trim())
    .join('\n');
}

const byNumber = (a: string, b: string): number =>
  Number(a.match(/(\d+)\.xml$/)?.[1] ?? 0) - Number(b.match(/(\d+)\.xml$/)?.[1] ?? 0);

function officeText(buf: Buffer, kind: 'docx' | 'xlsx' | 'pptx'): string | null {
  const entries = readZipEntries(buf);
  if (!entries) return null;
  const get = (name: string): string | null => {
    const e = entries.find((x) => x.name === name);
    const data = e ? readZipEntry(buf, e) : null;
    return data ? data.toString('utf8') : null;
  };
  if (kind === 'docx') {
    const xml = get('word/document.xml');
    return xml === null ? null : docxText(xml);
  }
  if (kind === 'pptx') {
    const slides = entries.map((e) => e.name).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort(byNumber);
    if (!slides.length) return null;
    return slides.map((name, i) => `--- 第 ${i + 1} 页 ---\n${pptxSlideText(get(name) ?? '')}`).join('\n\n');
  }
  // xlsx：工作表名来自 workbook.xml，按 sheetN.xml 顺序对应（足够常见情况）
  const shared = xlsxSharedStrings(get('xl/sharedStrings.xml') ?? '');
  const names = [...(get('xl/workbook.xml') ?? '').matchAll(/<sheet\s[^>]*name="([^"]*)"/g)].map((m) => decodeXml(m[1] ?? ''));
  const sheets = entries.map((e) => e.name).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort(byNumber);
  if (!sheets.length) return null;
  return sheets.map((name, i) => `--- 工作表：${names[i] ?? `Sheet${i + 1}`} ---\n${xlsxSheetText(get(name) ?? '', shared)}`).join('\n\n');
}

function zipListing(buf: Buffer): string | null {
  const entries = readZipEntries(buf);
  if (!entries) return null;
  const files = entries.filter((e) => !e.name.endsWith('/'));
  const shown = files.slice(0, 200).map((e) => `${e.name}（${e.size} 字节）`);
  if (files.length > shown.length) shown.push(`……共 ${files.length} 个文件`);
  return `压缩包内的文件列表（内容未解压）：\n${shown.join('\n')}`;
}

async function pdfText(bytes: Uint8Array): Promise<{ text: string; pages: number }> {
  // 动态 import：pdf.js 体积不小，只有真遇到 PDF 才加载
  const { getDocumentProxy } = await import('unpdf');
  const doc = await getDocumentProxy(new Uint8Array(bytes));
  try {
    const pages = Math.min(doc.numPages, PDF_MAX_PAGES);
    const out: string[] = [];
    for (let i = 1; i <= pages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      const text = content.items
        .map((item) => ('str' in item ? `${item.str}${item.hasEOL ? '\n' : ''}` : ''))
        .join('')
        .trim();
      out.push(`--- 第 ${i} 页 ---\n${text}`);
      page.cleanup();
    }
    if (doc.numPages > pages) out.push(`（PDF 共 ${doc.numPages} 页，这里只读了前 ${pages} 页）`);
    return { text: out.join('\n\n'), pages: doc.numPages };
  } finally {
    await doc.cleanup().catch(() => undefined);
    await doc.loadingTask?.destroy().catch(() => undefined);
  }
}

/** 文字截断到 maxChars（按字符，不切断代理对）。 */
function clip(text: string, maxChars: number): { text: string; truncated: boolean } {
  const chars = Array.from(text);
  return chars.length > maxChars
    ? { text: chars.slice(0, maxChars).join(''), truncated: true }
    : { text, truncated: false };
}

/**
 * 把一个文件的字节转成文字。永不抛错：解析失败返回 `{ ok:false, reason:'unreadable' }`。
 */
export async function extractFileText(
  bytes: Uint8Array,
  contentType: string,
  name: string,
  maxChars: number,
): Promise<FileTextResult> {
  const ext = EXT(name);
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let kind = '';
  let raw: string | null = null;
  let pages: number | undefined;
  try {
    if (contentType === 'application/pdf' || ext === 'pdf') {
      kind = 'pdf';
      const pdf = await pdfText(bytes);
      raw = pdf.text;
      pages = pdf.pages;
    } else if (contentType === DOCX || ext === 'docx') {
      kind = 'docx';
      raw = officeText(buf, 'docx');
    } else if (contentType === XLSX || ext === 'xlsx') {
      kind = 'xlsx';
      raw = officeText(buf, 'xlsx');
    } else if (contentType === PPTX || ext === 'pptx') {
      kind = 'pptx';
      raw = officeText(buf, 'pptx');
    } else if (contentType === 'application/zip' || ext === 'zip') {
      kind = 'zip';
      raw = zipListing(buf);
    } else if (TEXT_TYPES.has(contentType) || ['txt', 'md', 'markdown', 'csv', 'json'].includes(ext)) {
      kind = 'text';
      raw = decodeText(bytes);
    } else {
      return { ok: false, reason: 'unsupported' };
    }
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  if (raw === null) return { ok: false, reason: 'unreadable' };
  // 页眉「--- 第 N 页 ---」之外没有字 → 当成空（扫描版 PDF）
  if (!raw.replace(/---[^\n]*---/g, '').trim()) return { ok: false, reason: 'empty', ...(pages !== undefined ? { pages } : {}) };
  return { ok: true, kind, ...clip(raw, maxChars), ...(pages !== undefined ? { pages } : {}) };
}
