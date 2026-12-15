#!/usr/bin/env node
// fcloud「照模板做」工具（3.11.0）。沙箱里预装在 /opt/office/template.mjs。
//
// 让模型既能**看到**用户上传的模板（每页渲染成 PNG），又能**读到**精确格式（页面设置、字体字号、
// 样式表、版式、列宽……），并在**原文件上原地修改**：样式表、页眉页脚、编号、母版、主题都原样保留，
// 只改要改的段落 / 幻灯片 / 单元格。最后还能把成品和模板做格式对比。
//
// 命令：
//   prepare <file>                     worker 在放入上传文件时调用：渲染页面图 + 写格式说明
//   inspect <file>                     打印格式说明（Markdown）
//   render  <file> <outdir> [maxPages] 渲染成 page-N.png（宽 1100px）
//   outline <file>                     docx：逐段 / 逐表编号；pptx：逐页逐个形状
//   edit    <template> <ops.json> <out> 在模板副本上按操作清单原地修改（docx / pptx）
//   compare <template> <output>        格式对比，输出 JSON（FinalCheck 用）
//
// 只依赖 jszip + @xmldom/xmldom（同目录 node_modules），xlsx 用 /opt/xlsx 里的 exceljs。
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import JSZip from 'jszip';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------- 通用
const kindOf = (file) => {
  const ext = extname(file).toLowerCase();
  if (ext === '.docx' || ext === '.docm') return 'docx';
  if (ext === '.pptx' || ext === '.pptm') return 'pptx';
  if (ext === '.xlsx' || ext === '.xlsm') return 'xlsx';
  if (ext === '.pdf') return 'pdf';
  if (['.doc', '.ppt', '.xls', '.odt', '.odp', '.ods', '.rtf'].includes(ext)) return 'legacy';
  return 'other';
};

const fail = (msg) => { console.error(`错误：${msg}`); process.exit(1); };
const parseXml = (xml) => new DOMParser().parseFromString(xml, 'text/xml');
const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';
const serialize = (doc) => {
  const out = new XMLSerializer().serializeToString(doc);
  return out.startsWith('<?xml') ? out : XML_DECL + out;
};
const elems = (node) => (node ? Array.from(node.childNodes).filter((n) => n.nodeType === 1) : []);
const child = (node, tag) => elems(node).find((n) => n.nodeName === tag) ?? null;
const all = (node, tag) => (node ? Array.from(node.getElementsByTagName(tag)) : []);
const attr = (node, name) => (node && node.getAttribute(name)) || '';
const round1 = (n) => Math.round(n * 10) / 10;
const cm = (twips) => round1(Number(twips) / 567);
const emuCm = (emu) => round1(Number(emu) / 360000);
const clip = (s, n = 60) => {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

async function loadZip(file) {
  return JSZip.loadAsync(readFileSync(file));
}
async function readPart(zip, path) {
  const f = zip.file(path);
  return f ? parseXml(await f.async('string')) : null;
}
async function saveZip(zip, out) {
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, buf);
}

// 常见纸张（cm，纵向）
const PAPERS = [['A4', 21.0, 29.7], ['A3', 29.7, 42.0], ['A5', 14.8, 21.0], ['B5', 17.6, 25.0], ['Letter', 21.6, 27.9], ['16开', 18.4, 26.0]];
const paperName = (w, h) => {
  const [a, b] = w < h ? [w, h] : [h, w];
  const hit = PAPERS.find(([, pw, ph]) => Math.abs(pw - a) < 0.3 && Math.abs(ph - b) < 0.3);
  return hit ? hit[0] : `${w}×${h}cm`;
};

// 中文字号对照（pt）
const CN_SIZES = [[42, '初号'], [36, '小初'], [26, '一号'], [24, '小一'], [22, '二号'], [18, '小二'], [16, '三号'], [15, '小三'], [14, '四号'], [12, '小四'], [10.5, '五号'], [9, '小五'], [7.5, '六号']];
const ptLabel = (pt) => {
  if (!pt) return '';
  const cn = CN_SIZES.find(([v]) => Math.abs(v - pt) < 0.01);
  return cn ? `${pt}pt（${cn[1]}）` : `${pt}pt`;
};

// ---------------------------------------------------------------- DOCX：读
function docxRunFormat(rPr) {
  if (!rPr) return {};
  const fonts = child(rPr, 'w:rFonts');
  const sz = child(rPr, 'w:sz');
  const color = child(rPr, 'w:color');
  const on = (tag) => {
    const n = child(rPr, tag);
    if (!n) return undefined;
    const v = attr(n, 'w:val');
    return !(v === '0' || v === 'false');
  };
  return {
    eastAsia: attr(fonts, 'w:eastAsia') || (attr(fonts, 'w:eastAsiaTheme') ? `主题${attr(fonts, 'w:eastAsiaTheme').startsWith('major') ? '标题' : '正文'}字体` : undefined),
    ascii: attr(fonts, 'w:ascii') || attr(fonts, 'w:hAnsi') || undefined,
    size: sz ? Number(attr(sz, 'w:val')) / 2 : undefined,
    bold: on('w:b'),
    italic: on('w:i'),
    color: color ? attr(color, 'w:val') : undefined,
  };
}

function docxParaFormat(pPr) {
  if (!pPr) return {};
  const jc = child(pPr, 'w:jc');
  const sp = child(pPr, 'w:spacing');
  const ind = child(pPr, 'w:ind');
  const out = {};
  if (jc) out.align = attr(jc, 'w:val');
  if (sp) {
    if (attr(sp, 'w:before')) out.before = `${Number(attr(sp, 'w:before')) / 20}pt`;
    if (attr(sp, 'w:after')) out.after = `${Number(attr(sp, 'w:after')) / 20}pt`;
    const line = attr(sp, 'w:line');
    const rule = attr(sp, 'w:lineRule');
    if (line) out.line = rule === 'exact' || rule === 'atLeast' ? `${Number(line) / 20}pt(${rule})` : `${round1(Number(line) / 240)}倍`;
  }
  if (ind) {
    const fl = attr(ind, 'w:firstLineChars') ? `${Number(attr(ind, 'w:firstLineChars')) / 100}字符` : attr(ind, 'w:firstLine') ? `${cm(attr(ind, 'w:firstLine'))}cm` : '';
    if (fl) out.firstLine = fl;
    const left = attr(ind, 'w:left') || attr(ind, 'w:start');
    if (left && left !== '0') out.left = `${cm(left)}cm`;
  }
  return out;
}

async function docxModel(file) {
  const zip = await loadZip(file);
  const doc = await readPart(zip, 'word/document.xml');
  if (!doc) fail('不是有效的 .docx（没有 word/document.xml）');
  const styles = await readPart(zip, 'word/styles.xml');
  const theme = await readPart(zip, 'word/theme/theme1.xml');
  const body = all(doc, 'w:body')[0];
  const blocks = elems(body).filter((n) => n.nodeName !== 'w:sectPr');
  const styleMap = new Map();
  for (const s of all(styles, 'w:style')) {
    styleMap.set(attr(s, 'w:styleId'), {
      id: attr(s, 'w:styleId'),
      type: attr(s, 'w:type'),
      name: attr(child(s, 'w:name'), 'w:val'),
      basedOn: attr(child(s, 'w:basedOn'), 'w:val'),
      run: docxRunFormat(child(s, 'w:rPr')),
      para: docxParaFormat(child(s, 'w:pPr')),
      isDefault: attr(s, 'w:default') === '1',
    });
  }
  const defaults = docxRunFormat(all(all(styles, 'w:docDefaults')[0] ?? null, 'w:rPr')[0] ?? null);
  const themeFont = (tag) => {
    const f = all(theme, tag)[0];
    if (!f) return null;
    const hans = elems(f).find((n) => n.nodeName === 'a:font' && attr(n, 'script') === 'Hans');
    return { latin: attr(child(f, 'a:latin'), 'typeface'), ea: attr(child(f, 'a:ea'), 'typeface') || attr(hans, 'typeface') };
  };
  return { zip, doc, body, blocks, styleMap, defaults, theme: { major: themeFont('a:majorFont'), minor: themeFont('a:minorFont') } };
}

const docxText = (node) => all(node, 'w:t').map((t) => t.textContent).join('');
const docxStyleId = (p) => attr(child(child(p, 'w:pPr'), 'w:pStyle'), 'w:val');

/** 样式的实际字体字号（顺着 basedOn 往上找，最后落到 docDefaults）。 */
function effectiveStyle(m, id) {
  const chain = [];
  let cur = m.styleMap.get(id) ?? [...m.styleMap.values()].find((s) => s.type === 'paragraph' && s.isDefault);
  const seen = new Set();
  while (cur && !seen.has(cur.id)) { seen.add(cur.id); chain.push(cur); cur = m.styleMap.get(cur.basedOn); }
  const run = { ...m.defaults };
  const para = {};
  for (const s of chain.reverse()) {
    for (const [k, v] of Object.entries(s.run)) if (v !== undefined) run[k] = v;
    Object.assign(para, s.para);
  }
  return { name: chain.at(-1)?.name ?? id, run, para };
}

function fmtRun(r) {
  const font = [r.eastAsia, r.ascii].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(' / ');
  return [font, ptLabel(r.size), r.bold ? '加粗' : '', r.italic ? '斜体' : '', r.color && r.color !== 'auto' && r.color !== '000000' ? `#${r.color}` : ''].filter(Boolean).join('，');
}
const fmtPara = (p) => Object.entries(p).map(([k, v]) => `${{ align: '对齐', before: '段前', after: '段后', line: '行距', firstLine: '首行缩进', left: '左缩进' }[k] ?? k} ${v}`).join('，');

async function docxSection(m) {
  const sect = child(m.body, 'w:sectPr') ?? all(m.body, 'w:sectPr').at(-1);
  const pgSz = child(sect, 'w:pgSz');
  const pgMar = child(sect, 'w:pgMar');
  const w = cm(attr(pgSz, 'w:w') || 11906);
  const h = cm(attr(pgSz, 'w:h') || 16838);
  const headers = [];
  for (const ref of [...all(sect, 'w:headerReference'), ...all(sect, 'w:footerReference')]) {
    const rels = await readPart(m.zip, 'word/_rels/document.xml.rels');
    const rel = all(rels, 'Relationship').find((r) => attr(r, 'Id') === attr(ref, 'r:id'));
    if (!rel) continue;
    const part = await readPart(m.zip, `word/${attr(rel, 'Target').replace(/^\//, '')}`);
    const text = clip(docxText(part), 40);
    headers.push(`${ref.nodeName === 'w:headerReference' ? '页眉' : '页脚'}(${attr(ref, 'w:type') || 'default'})：${text || '（无文字，可能是页码或图片）'}`);
  }
  return {
    w, h,
    orient: w > h ? '横向' : '纵向',
    paper: paperName(w, h),
    margins: pgMar ? { top: cm(attr(pgMar, 'w:top')), bottom: cm(attr(pgMar, 'w:bottom')), left: cm(attr(pgMar, 'w:left')), right: cm(attr(pgMar, 'w:right')) } : null,
    headers,
  };
}

/**
 * 段落里的分页：手动分页符（w:br type=page）、「段前分页」、分节符。
 * 返回给 outline 看的说明；没有分页返回空串。
 */
function docxPageBreak(p) {
  const pPr = child(p, 'w:pPr');
  const before = child(pPr, 'w:pageBreakBefore');
  if (before && !['0', 'false'].includes(attr(before, 'w:val'))) return '段前分页：这一段从新的一页开始';
  if (all(p, 'w:br').some((br) => attr(br, 'w:type') === 'page')) return '分页符：后面的内容在下一页';
  const sect = child(pPr, 'w:sectPr');
  if (sect) {
    const type = attr(child(sect, 'w:type'), 'w:val');
    if (type !== 'continuous') return '分节符：后面的内容在下一页';
  }
  return '';
}

/** 逐块列出；连续、格式相同的空段合并成一行（编号范围），省 token。 */
function docxBlockLines(m, limit = Infinity) {
  const out = [];
  let i = 0;
  while (i < m.blocks.length && out.length < limit) {
    const line = docxBlockLine(m, m.blocks[i], i);
    if (line.endsWith('（空段）')) {
      const sig = line.replace(/^\[\d+\] /, '');
      let j = i;
      while (j + 1 < m.blocks.length && docxBlockLine(m, m.blocks[j + 1], j + 1).replace(/^\[\d+\] /, '') === sig) j += 1;
      if (j > i) { out.push(`[${i}–${j}] ${sig.replace('（空段）', `（${j - i + 1} 个空段，模板留给填写的位置）`)}`); i = j + 1; continue; }
    }
    out.push(line);
    i += 1;
  }
  return { lines: out, rest: m.blocks.length - i };
}

function docxBlockLine(m, n, i) {
  if (n.nodeName === 'w:tbl') {
    const rows = all(n, 'w:tr');
    const cols = Math.max(0, ...rows.map((r) => elems(r).filter((c) => c.nodeName === 'w:tc').length));
    const style = attr(child(child(n, 'w:tblPr'), 'w:tblStyle'), 'w:val');
    const cellsOf = (r) => elems(r).filter((c) => c.nodeName === 'w:tc').map((c) => clip(docxText(c), 14) || '□').join(' | ');
    const head = `[${i}] 表格 ${rows.length}行×${cols}列${style ? ` style=${style}` : ''}（setCell 的 row/col 从 0 数，□ 是空单元格）`;
    const shown = rows.slice(0, 12).map((r, k) => `\n    行${k}: ${cellsOf(r)}`).join('');
    return head + shown + (rows.length > 12 ? `\n    …… 共 ${rows.length} 行` : '');
  }
  if (n.nodeName !== 'w:p') return `[${i}] ${n.nodeName}`;
  const sid = docxStyleId(n);
  const eff = effectiveStyle(m, sid);
  const firstRun = all(n, 'w:r').find((r) => docxText(r).trim());
  // 空段落：Word 里在这里打字会用「段落标记」的格式（pPr/rPr），所以报告它
  const direct = docxRunFormat(firstRun ? child(firstRun, 'w:rPr') : child(child(n, 'w:pPr'), 'w:rPr'));
  const run = { ...eff.run };
  for (const [k, v] of Object.entries(direct)) if (v !== undefined) run[k] = v;
  const para = { ...eff.para, ...docxParaFormat(child(n, 'w:pPr')) };
  const text = docxText(n);
  const hasImg = all(n, 'w:drawing').length + all(n, 'w:pict').length > 0;
  // 分页标记要写出来：以前分页符所在的段落只显示「（空段）」，agent 看不出模板第 1 页在哪结束。
  const brk = docxPageBreak(n);
  return `[${i}] ${sid ? `style=${sid}(${eff.name})` : 'style=正文'}${para.align ? ` ${para.align}` : ''} ${fmtRun(run)}${hasImg ? ' [含图片]' : ''}${brk ? ` [${brk}]` : ''} | ${text ? clip(text) : '（空段）'}`;
}

/**
 * 模板里「要填的空格」：表格里的空单元格，标签取同一行左边最近的非空单元格（表单式），
 * 没有就取同一列第 0 行（表头式）。agent 最容易漏的就是这些（3.11.0 线上实测：表格一格没填）。
 */
function docxFillSlots(m) {
  const slots = [];
  m.blocks.forEach((n, i) => {
    if (n.nodeName !== 'w:tbl') return;
    const rows = elems(n).filter((r) => r.nodeName === 'w:tr').map((r) => elems(r).filter((c) => c.nodeName === 'w:tc'));
    rows.forEach((cells, row) => cells.forEach((tc, col) => {
      if (docxText(tc).trim()) return;
      let label = '';
      for (let k = col - 1; k >= 0 && !label; k--) label = docxText(cells[k]).trim();
      if (!label && row > 0) label = docxText(rows[0][col] ?? null).trim();
      slots.push({ at: i, row, col, label: clip(label, 20) });
    }));
  });
  return slots;
}

async function inspectDocx(file) {
  const m = await docxModel(file);
  const sec = await docxSection(m);
  const L = [];
  L.push(`# 格式说明：${basename(file)}（Word）`, '');
  L.push('## 页面设置');
  L.push(`- 纸张：${sec.paper} ${sec.orient}（${sec.w}×${sec.h}cm）`);
  if (sec.margins) L.push(`- 页边距：上 ${sec.margins.top} / 下 ${sec.margins.bottom} / 左 ${sec.margins.left} / 右 ${sec.margins.right} cm`);
  L.push(`- ${sec.headers.length ? sec.headers.join('；') : '没有页眉页脚'}`);
  L.push('', '## 字体');
  L.push(`- 文档默认：${fmtRun(m.defaults) || '（未设置，跟随主题）'}`);
  if (m.theme.minor) L.push(`- 主题字体：正文 ${m.theme.minor.latin || '-'} / ${m.theme.minor.ea || '-'}，标题 ${m.theme.major?.latin || '-'} / ${m.theme.major?.ea || '-'}`);

  // 用到的段落样式
  const used = new Map();
  for (const p of all(m.body, 'w:p')) {
    const id = docxStyleId(p) || '';
    used.set(id, (used.get(id) ?? 0) + 1);
  }
  L.push('', '## 文档里用到的段落样式（新内容请沿用这些样式）');
  for (const [id, count] of [...used.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)) {
    const eff = effectiveStyle(m, id);
    L.push(`- ${id ? `\`${id}\`（${eff.name}）` : '正文（默认样式）'}×${count}：${fmtRun(eff.run) || '默认字体'}${fmtPara(eff.para) ? `；${fmtPara(eff.para)}` : ''}`);
  }

  // 直接格式（很多中文模板不用样式，直接给每段设字体字号）
  const combos = new Map();
  for (const r of all(m.body, 'w:r')) {
    if (!docxText(r).trim()) continue;
    const f = fmtRun(docxRunFormat(child(r, 'w:rPr')));
    if (f) combos.set(f, (combos.get(f) ?? 0) + 1);
  }
  if (combos.size) {
    L.push('', '## 直接设置在文字上的格式（出现次数）');
    for (const [f, c] of [...combos.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)) L.push(`- ${f} ×${c}`);
  }

  const slots = docxFillSlots(m);
  if (slots.length) {
    L.push('', `## 需要填写的位置（表格里 ${slots.length} 个空格，**先把这些填上**，用户没给的信息留空或合理填写）`);
    for (const s of slots.slice(0, 40)) L.push(`- \`{"op":"setCell","at":${s.at},"row":${s.row},"col":${s.col},"text":"…"}\` ← ${s.label || '（无标签）'}`);
  }
  const tables = m.blocks.filter((n) => n.nodeName === 'w:tbl').length;
  const images = all(m.body, 'w:drawing').length;
  L.push('', `## 结构（共 ${m.blocks.length} 块：${all(m.body, 'w:p').length} 段，${tables} 个表格，${images} 张图片）`);
  const listed = docxBlockLines(m, 80);
  for (const line of listed.lines) L.push(`- ${line}`);
  if (listed.rest > 0) L.push(`- …… 还有 ${listed.rest} 块，完整列表用 outline 命令`);
  L.push('', HOWTO.docx);
  return L.join('\n');
}

// ---------------------------------------------------------------- DOCX：改
const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

function firstRunProps(p) {
  const r = all(p, 'w:r').find((x) => docxText(x).length) ?? all(p, 'w:r')[0];
  const rPr = child(r, 'w:rPr') ?? child(child(p, 'w:pPr'), 'w:rPr');
  return rPr ? rPr.cloneNode(true) : null;
}

// OOXML 子元素有固定顺序（Word 对顺序比 LibreOffice 严格），新元素按顺序插入
const RPR_ORDER = ['w:rStyle', 'w:rFonts', 'w:b', 'w:bCs', 'w:i', 'w:iCs', 'w:caps', 'w:smallCaps', 'w:strike', 'w:dstrike', 'w:outline', 'w:shadow', 'w:emboss', 'w:imprint', 'w:noProof', 'w:snapToGrid', 'w:vanish', 'w:webHidden', 'w:color', 'w:spacing', 'w:w', 'w:kern', 'w:position', 'w:sz', 'w:szCs', 'w:highlight', 'w:u', 'w:effect', 'w:bdr', 'w:shd', 'w:fitText', 'w:vertAlign', 'w:rtl', 'w:cs', 'w:em', 'w:lang', 'w:eastAsianLayout', 'w:specVanish', 'w:oMath'];
const PPR_ORDER = ['w:pStyle', 'w:keepNext', 'w:keepLines', 'w:pageBreakBefore', 'w:framePr', 'w:widowControl', 'w:numPr', 'w:suppressLineNumbers', 'w:pBdr', 'w:shd', 'w:tabs', 'w:suppressAutoHyphens', 'w:kinsoku', 'w:wordWrap', 'w:overflowPunct', 'w:topLinePunct', 'w:autoSpaceDE', 'w:autoSpaceDN', 'w:bidi', 'w:adjustRightInd', 'w:snapToGrid', 'w:spacing', 'w:ind', 'w:contextualSpacing', 'w:mirrorIndents', 'w:suppressOverlap', 'w:jc', 'w:textDirection', 'w:textAlignment', 'w:textboxTightWrap', 'w:outlineLvl', 'w:divId', 'w:cnfStyle', 'w:rPr', 'w:sectPr', 'w:pPrChange'];

function putOrdered(parent, node, order) {
  const old = child(parent, node.nodeName);
  if (old) parent.removeChild(old);
  const idx = order.indexOf(node.nodeName);
  const ref = elems(parent).find((c) => order.indexOf(c.nodeName) > idx) ?? null;
  if (ref) parent.insertBefore(node, ref); else parent.appendChild(node);
}

function wEl(doc, tag, attrs = {}) {
  const n = doc.createElementNS(W_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
}

function setBool(doc, rPr, tag, on) {
  if (on === undefined) return;
  const old = child(rPr, tag);
  if (old) rPr.removeChild(old);
  putOrdered(rPr, wEl(doc, tag, on ? {} : { 'w:val': '0' }), RPR_ORDER);
  // 中文 / 复杂文字用 bCs / iCs，同步设置
  const cs = tag + 'Cs';
  if (RPR_ORDER.includes(cs)) putOrdered(rPr, wEl(doc, cs, on ? {} : { 'w:val': '0' }), RPR_ORDER);
}

/** 文字格式：bold / italic / underline / font（中西文同一字体）/ size（pt）/ color（RRGGBB）。 */
function applyRunFormat(doc, rPr, spec) {
  setBool(doc, rPr, 'w:b', spec.bold);
  setBool(doc, rPr, 'w:i', spec.italic);
  if (spec.underline !== undefined) {
    const old = child(rPr, 'w:u'); if (old) rPr.removeChild(old);
    if (spec.underline) putOrdered(rPr, wEl(doc, 'w:u', { 'w:val': 'single' }), RPR_ORDER);
  }
  if (spec.font) putOrdered(rPr, wEl(doc, 'w:rFonts', { 'w:ascii': spec.font, 'w:hAnsi': spec.font, 'w:eastAsia': spec.font, 'w:cs': spec.font }), RPR_ORDER);
  if (spec.size) {
    putOrdered(rPr, wEl(doc, 'w:sz', { 'w:val': Math.round(spec.size * 2) }), RPR_ORDER);
    putOrdered(rPr, wEl(doc, 'w:szCs', { 'w:val': Math.round(spec.size * 2) }), RPR_ORDER);
  }
  if (spec.color) putOrdered(rPr, wEl(doc, 'w:color', { 'w:val': String(spec.color).replace('#', '') }), RPR_ORDER);
}

const RUN_KEYS = ['bold', 'italic', 'underline', 'font', 'size', 'color'];

function makeRun(doc, baseRPr, spec) {
  const r = doc.createElementNS(W_NS, 'w:r');
  let rPr = baseRPr ? baseRPr.cloneNode(true) : null;
  if (RUN_KEYS.some((k) => spec[k] !== undefined)) {
    rPr = rPr ?? doc.createElementNS(W_NS, 'w:rPr');
    applyRunFormat(doc, rPr, spec);
  }
  if (rPr && rPr.nodeName === 'w:rPr') r.appendChild(rPr);
  const parts = String(spec.text ?? '').split('\t');
  parts.forEach((part, i) => {
    if (i > 0) r.appendChild(doc.createElementNS(W_NS, 'w:tab'));
    const t = doc.createElementNS(W_NS, 'w:t');
    t.setAttribute('xml:space', 'preserve');
    t.appendChild(doc.createTextNode(part));
    r.appendChild(t);
  });
  return r;
}

/** 段落里的每个 run：段落级的文字格式（bold/font/size…）作为默认值，run 自己写的优先。 */
const runSpecs = (item) => {
  if (typeof item === 'string') return [{ text: item }];
  const base = Object.fromEntries(RUN_KEYS.filter((k) => item[k] !== undefined).map((k) => [k, item[k]]));
  return (item.runs ?? [{ text: item.text ?? '' }]).map((r) => ({ ...base, ...(typeof r === 'string' ? { text: r } : r) }));
};

const ALIGN = { left: 'left', center: 'center', right: 'right', justify: 'both', both: 'both' };

/** 段落格式：style / align / firstLineChars / indentLeftCm / lineSpacing（倍数）/ spaceBeforePt / spaceAfterPt / pageBreakBefore。 */
function applyParaFormat(doc, p, item) {
  if (typeof item !== 'object') return;
  const keys = ['style', 'align', 'firstLineChars', 'indentLeftCm', 'lineSpacing', 'spaceBeforePt', 'spaceAfterPt', 'pageBreakBefore'];
  if (!keys.some((k) => item[k] !== undefined)) return;
  let pPr = child(p, 'w:pPr');
  if (!pPr) { pPr = doc.createElementNS(W_NS, 'w:pPr'); p.insertBefore(pPr, p.firstChild); }
  if (item.style) putOrdered(pPr, wEl(doc, 'w:pStyle', { 'w:val': item.style }), PPR_ORDER);
  if (item.align && ALIGN[item.align]) putOrdered(pPr, wEl(doc, 'w:jc', { 'w:val': ALIGN[item.align] }), PPR_ORDER);
  if (item.pageBreakBefore !== undefined) putOrdered(pPr, wEl(doc, 'w:pageBreakBefore', item.pageBreakBefore ? {} : { 'w:val': '0' }), PPR_ORDER);
  if (item.firstLineChars !== undefined || item.indentLeftCm !== undefined) {
    const ind = wEl(doc, 'w:ind');
    if (item.indentLeftCm !== undefined) ind.setAttribute('w:left', String(Math.round(item.indentLeftCm * 567)));
    if (item.firstLineChars !== undefined) {
      ind.setAttribute('w:firstLineChars', String(Math.round(item.firstLineChars * 100)));
      ind.setAttribute('w:firstLine', String(Math.round(item.firstLineChars * 240)));
    }
    putOrdered(pPr, ind, PPR_ORDER);
  }
  if (item.lineSpacing !== undefined || item.spaceBeforePt !== undefined || item.spaceAfterPt !== undefined) {
    // 在原有 spacing 上改，只动写了的那几项
    const sp = child(pPr, 'w:spacing')?.cloneNode(true) ?? wEl(doc, 'w:spacing');
    if (item.lineSpacing !== undefined) { sp.setAttribute('w:line', String(Math.round(item.lineSpacing * 240))); sp.setAttribute('w:lineRule', 'auto'); }
    if (item.spaceBeforePt !== undefined) { sp.removeAttribute('w:beforeLines'); sp.setAttribute('w:before', String(Math.round(item.spaceBeforePt * 20))); }
    if (item.spaceAfterPt !== undefined) { sp.removeAttribute('w:afterLines'); sp.setAttribute('w:after', String(Math.round(item.spaceAfterPt * 20))); }
    putOrdered(pPr, sp, PPR_ORDER);
  }
}

/** 把段落内容换掉：保留段落属性（样式、对齐、缩进、编号）和第一段文字的字体格式，再套用 item 里写的格式。 */
function setParagraph(doc, p, item) {
  const rPr = firstRunProps(p);
  for (const n of elems(p)) if (n.nodeName !== 'w:pPr' && !n.nodeName.startsWith('w:bookmark')) p.removeChild(n);
  for (const spec of runSpecs(item)) p.appendChild(makeRun(doc, rPr && rPr.nodeName === 'w:rPr' ? rPr : null, spec));
  applyParaFormat(doc, p, item);
}

function cloneParagraph(doc, like, item) {
  const p = like.cloneNode(true);
  setParagraph(doc, p, item);
  return p;
}

function setCell(doc, tc, text) {
  const ps = elems(tc).filter((n) => n.nodeName === 'w:p');
  const lines = String(text ?? '').split('\n');
  const first = ps[0] ?? tc.appendChild(doc.createElementNS(W_NS, 'w:p'));
  for (const extra of ps.slice(1)) tc.removeChild(extra);
  setParagraph(doc, first, lines[0]);
  let prev = first;
  for (const line of lines.slice(1)) {
    const p = cloneParagraph(doc, first, line);
    tc.insertBefore(p, prev.nextSibling);
    prev = p;
  }
}

function fillTable(doc, tbl, spec) {
  const rows = elems(tbl).filter((n) => n.nodeName === 'w:tr');
  const headerCount = spec.keepHeader === false ? 0 : Math.min(spec.headerRows ?? 1, rows.length - 1);
  if (spec.header) {
    elems(rows[0]).filter((c) => c.nodeName === 'w:tc').forEach((tc, i) => setCell(doc, tc, spec.header[i] ?? ''));
  }
  const body = rows.slice(headerCount);
  const proto = (body[0] ?? rows.at(-1)).cloneNode(true);
  for (const r of body) tbl.removeChild(r);
  for (const data of spec.rows ?? []) {
    const tr = proto.cloneNode(true);
    elems(tr).filter((c) => c.nodeName === 'w:tc').forEach((tc, i) => setCell(doc, tc, data[i] ?? ''));
    tbl.appendChild(tr);
  }
}

function replaceInParagraphs(doc, paragraphs, find, replace) {
  let hits = 0;
  for (const p of paragraphs) {
    if (!docxText(p).includes(find)) continue;
    const ts = all(p, 'w:t');
    const single = ts.find((t) => t.textContent.includes(find));
    if (single) {
      for (const t of ts) {
        if (!t.textContent.includes(find)) continue;
        const v = t.textContent.split(find).join(replace);
        while (t.firstChild) t.removeChild(t.firstChild);
        t.appendChild(doc.createTextNode(v));
        t.setAttribute('xml:space', 'preserve');
        hits += 1;
      }
    } else {
      // 占位符被拆在多个 run 里：整段合并成一个 run（沿用第一个 run 的格式）
      setParagraph(doc, p, docxText(p).split(find).join(replace));
      hits += 1;
    }
  }
  return hits;
}

async function editDocx(tpl, ops, out) {
  const m = await docxModel(tpl);
  const { doc, body } = m;
  const nodes = [...m.blocks];
  // like 永远拿模板里的**原始**段落 / 表格当样板：前面的操作可能已经改过它（比如 setText 加了粗），
  // 拿改过的当样板会把加粗之类带到所有新段落里（3.11.0 线上实测踩到）
  const originals = m.blocks.map((n) => n.cloneNode(true));
  const original = (i, what) => { at(i, what); return originals[i]; };
  const at = (i, what = 'at') => {
    const n = nodes[i];
    if (!n) fail(`${what}=${i} 超出范围（共 ${nodes.length} 块，先用 outline 看编号）`);
    return n;
  };
  const sectPr = child(body, 'w:sectPr');
  const log = [];
  for (const [k, op] of ops.entries()) {
    const name = op.op;
    if (name === 'replaceText' || name === 'setText') {
      const n = at(op.at);
      if (n.nodeName !== 'w:p') fail(`第 ${k + 1} 个操作：[${op.at}] 不是段落`);
      setParagraph(doc, n, op.runs ? op : { ...op, text: op.text ?? '' });
    } else if (name === 'insertAfter' || name === 'insertBefore' || name === 'append') {
      const anchor = name === 'append' ? null : at(op.at);
      const likeIdx = op.like ?? op.at;
      const like = likeIdx === undefined
        ? originals.filter((n) => n.nodeName === 'w:p').at(-1)
        : original(likeIdx, 'like');
      const made = [];
      for (const item of op.paragraphs ?? []) {
        if (like.nodeName !== 'w:p') fail(`第 ${k + 1} 个操作：like=[${likeIdx}] 不是段落`);
        made.push(cloneParagraph(doc, like, item));
      }
      if (op.table) {
        const tLike = original(op.table.like, 'table.like');
        if (tLike.nodeName !== 'w:tbl') fail(`第 ${k + 1} 个操作：table.like=[${op.table.like}] 不是表格`);
        const t = tLike.cloneNode(true);
        fillTable(doc, t, op.table);
        made.push(t);
      }
      // 新块按顺序放在参照节点前面：insertBefore=锚点，insertAfter=锚点的下一个，append=sectPr（文末）
      const ref = name === 'insertBefore' ? anchor : name === 'append' ? sectPr : anchor.nextSibling;
      const parent = name === 'append' ? body : anchor.parentNode;
      for (const n of made) { if (ref) parent.insertBefore(n, ref); else parent.appendChild(n); }
    } else if (name === 'delete') {
      const from = op.at ?? op.from;
      const to = op.to ?? from;
      for (let i = from; i <= to; i++) { const n = at(i); if (n.parentNode) n.parentNode.removeChild(n); }
    } else if (name === 'fillTable') {
      const n = at(op.at);
      if (n.nodeName !== 'w:tbl') fail(`第 ${k + 1} 个操作：[${op.at}] 不是表格`);
      fillTable(doc, n, op);
    } else if (name === 'setCell') {
      const n = at(op.at);
      const tr = elems(n).filter((x) => x.nodeName === 'w:tr')[op.row];
      const tc = elems(tr).filter((x) => x.nodeName === 'w:tc')[op.col];
      if (!tc) fail(`第 ${k + 1} 个操作：表格 [${op.at}] 没有第 ${op.row} 行第 ${op.col} 列（从 0 数）`);
      setCell(doc, tc, op.text);
    } else if (name === 'replaceAll') {
      let hits = replaceInParagraphs(doc, all(body, 'w:p'), op.find, op.replace ?? '');
      for (const path of Object.keys(m.zip.files).filter((p) => /^word\/(header|footer)\d*\.xml$/.test(p))) {
        const part = await readPart(m.zip, path);
        const h = replaceInParagraphs(part, all(part, 'w:p'), op.find, op.replace ?? '');
        if (h) { m.zip.file(path, serialize(part)); hits += h; }
      }
      log.push(`replaceAll「${op.find}」：${hits} 处`);
    } else {
      fail(`第 ${k + 1} 个操作：不认识的 op「${name}」`);
    }
  }
  m.zip.file('word/document.xml', serialize(doc));
  await saveZip(m.zip, out);
  return log;
}

// ---------------------------------------------------------------- PPTX
async function pptxModel(file) {
  const zip = await loadZip(file);
  const pres = await readPart(zip, 'ppt/presentation.xml');
  if (!pres) fail('不是有效的 .pptx（没有 ppt/presentation.xml）');
  const presRels = await readPart(zip, 'ppt/_rels/presentation.xml.rels');
  const relTarget = (rels, id) => attr(all(rels, 'Relationship').find((r) => attr(r, 'Id') === id), 'Target');
  const slides = all(pres, 'p:sldId').map((s) => ({ node: s, path: `ppt/${relTarget(presRels, attr(s, 'r:id')).replace(/^\/?ppt\//, '')}` }));
  const sz = all(pres, 'p:sldSz')[0];
  return { zip, pres, presRels, slides, cx: Number(attr(sz, 'cx') || 12192000), cy: Number(attr(sz, 'cy') || 6858000), relTarget };
}

const relsPathOf = (part) => `${dirname(part)}/_rels/${basename(part)}.rels`;
const resolvePart = (from, target) => {
  if (target.startsWith('/')) return target.slice(1);
  const parts = dirname(from).split('/');
  for (const seg of target.split('/')) { if (seg === '..') parts.pop(); else if (seg !== '.') parts.push(seg); }
  return parts.join('/');
};

async function slideLayoutName(m, slidePath) {
  const rels = await readPart(m.zip, relsPathOf(slidePath));
  const rel = all(rels, 'Relationship').find((r) => attr(r, 'Type').endsWith('/slideLayout'));
  if (!rel) return '';
  const layout = await readPart(m.zip, resolvePart(slidePath, attr(rel, 'Target')));
  return attr(all(layout, 'p:cSld')[0], 'name');
}

function pptxShapes(slideDoc) {
  const tree = all(slideDoc, 'p:spTree')[0];
  const out = [];
  const walk = (node) => {
    for (const n of elems(node)) {
      if (n.nodeName === 'p:grpSp') { walk(n); continue; }
      if (!['p:sp', 'p:pic', 'p:graphicFrame', 'p:cxnSp'].includes(n.nodeName)) continue;
      const cNvPr = all(n, 'p:cNvPr')[0];
      const ph = all(n, 'p:ph')[0];
      const off = all(n, 'a:off')[0];
      const ext = all(n, 'a:ext')[0];
      const txBody = child(n, 'p:txBody');
      const paras = txBody ? elems(txBody).filter((x) => x.nodeName === 'a:p') : [];
      const sz = all(txBody, 'a:rPr').map((r) => attr(r, 'sz')).find(Boolean) || all(txBody, 'a:endParaRPr').map((r) => attr(r, 'sz')).find(Boolean);
      const font = all(txBody, 'a:latin').map((f) => attr(f, 'typeface')).find(Boolean) || all(txBody, 'a:ea').map((f) => attr(f, 'typeface')).find(Boolean);
      out.push({
        node: n,
        kind: { 'p:sp': txBody ? '文本框' : '形状', 'p:pic': '图片', 'p:graphicFrame': all(n, 'a:tbl').length ? '表格' : '图表/对象', 'p:cxnSp': '连线' }[n.nodeName],
        id: attr(cNvPr, 'id'),
        name: attr(cNvPr, 'name'),
        ph: ph ? `${attr(ph, 'type') || 'body'}${attr(ph, 'idx') ? `#${attr(ph, 'idx')}` : ''}` : '',
        box: off && ext ? { x: Number(attr(off, 'x')), y: Number(attr(off, 'y')), w: Number(attr(ext, 'cx')), h: Number(attr(ext, 'cy')) } : null,
        paras,
        text: paras.map((p) => all(p, 'a:t').map((t) => t.textContent).join('')).filter(Boolean),
        size: sz ? Number(sz) / 100 : undefined,
        font,
      });
    }
  };
  walk(tree);
  return out;
}

const pct = (v, total) => `${Math.round((v / total) * 100)}%`;

async function pptxOutlineLines(m) {
  const L = [];
  for (const [i, s] of m.slides.entries()) {
    const doc = await readPart(m.zip, s.path);
    L.push(`### 第 ${i + 1} 页（版式：${(await slideLayoutName(m, s.path)) || '未知'}）`);
    for (const sh of pptxShapes(doc)) {
      const pos = sh.box ? ` 位置 x${pct(sh.box.x, m.cx)} y${pct(sh.box.y, m.cy)} 宽${pct(sh.box.w, m.cx)} 高${pct(sh.box.h, m.cy)}` : sh.ph ? ' 位置继承版式' : '';
      const fmt = [sh.font, sh.size ? `${sh.size}pt` : ''].filter(Boolean).join(' ');
      L.push(`- 「${sh.name}」${sh.kind}${sh.ph ? ` 占位符=${sh.ph}` : ''}${pos}${fmt ? ` ${fmt}` : ''}${sh.text.length ? ` | ${clip(sh.text.join(' / '), 70)}（${sh.text.length} 段）` : ''}`);
    }
  }
  return L;
}

async function inspectPptx(file) {
  const m = await pptxModel(file);
  const theme = await readPart(m.zip, 'ppt/theme/theme1.xml');
  const L = [`# 格式说明：${basename(file)}（PPT）`, ''];
  const ratio = m.cx / m.cy;
  L.push('## 页面', `- 幻灯片尺寸：${emuCm(m.cx)}×${emuCm(m.cy)}cm（${Math.abs(ratio - 16 / 9) < 0.02 ? '16:9' : Math.abs(ratio - 4 / 3) < 0.02 ? '4:3' : ratio.toFixed(2)}），共 ${m.slides.length} 页`);
  if (theme) {
    const f = (tag) => { const n = all(theme, tag)[0]; return n ? `${attr(child(n, 'a:latin'), 'typeface') || '-'} / ${attr(child(n, 'a:ea'), 'typeface') || '-'}` : '-'; };
    L.push('', '## 主题', `- 标题字体：${f('a:majorFont')}；正文字体：${f('a:minorFont')}`);
    const scheme = all(theme, 'a:clrScheme')[0];
    const colors = elems(scheme).map((c) => {
      const v = all(c, 'a:srgbClr')[0] ? attr(all(c, 'a:srgbClr')[0], 'val') : attr(all(c, 'a:sysClr')[0], 'lastClr');
      return `${c.nodeName.replace('a:', '')} #${v}`;
    });
    if (colors.length) L.push(`- 配色：${colors.join('，')}`);
  }
  const layouts = [];
  for (const path of Object.keys(m.zip.files).filter((p) => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(p))) {
    layouts.push(attr(all(await readPart(m.zip, path), 'p:cSld')[0], 'name'));
  }
  if (layouts.length) L.push('', '## 母版里的版式', `- ${layouts.filter(Boolean).join('，')}`);
  L.push('', '## 每页内容（形状名、位置占整页的比例、字体字号、文字）');
  L.push(...(await pptxOutlineLines(m)));
  L.push('', HOWTO.pptx);
  return L.join('\n');
}

async function editPptx(tpl, ops, out) {
  const m = await pptxModel(tpl);
  const { zip, pres, presRels } = m;
  const ctPath = '[Content_Types].xml';
  const ct = await readPart(zip, ctPath);
  const list = all(pres, 'p:sldIdLst')[0];
  const order = () => elems(list).filter((n) => n.nodeName === 'p:sldId');
  const pathOf = (sldId) => `ppt/${m.relTarget(presRels, attr(sldId, 'r:id')).replace(/^\/?ppt\//, '')}`;
  const slideAt = (n, k) => {
    const s = order()[n - 1];
    if (!s) fail(`第 ${k + 1} 个操作：没有第 ${n} 页（现在共 ${order().length} 页）`);
    return s;
  };
  const cache = new Map();
  const slideDoc = async (path) => { if (!cache.has(path)) cache.set(path, await readPart(zip, path)); return cache.get(path); };
  let nextNum = Math.max(0, ...Object.keys(zip.files).map((p) => Number((p.match(/^ppt\/slides\/slide(\d+)\.xml$/) ?? [])[1] ?? 0))) + 1;
  let nextId = Math.max(256, ...order().map((s) => Number(attr(s, 'id')))) + 1;
  let nextRid = Math.max(0, ...all(presRels, 'Relationship').map((r) => Number(attr(r, 'Id').replace(/\D/g, '')) || 0)) + 1;

  for (const [k, op] of ops.entries()) {
    if (op.op === 'duplicate') {
      const src = slideAt(op.slide, k);
      const srcPath = pathOf(src);
      const newPath = `ppt/slides/slide${nextNum}.xml`;
      zip.file(newPath, serialize(await slideDoc(srcPath)));
      const rels = await readPart(zip, relsPathOf(srcPath));
      if (rels) {
        for (const r of all(rels, 'Relationship')) if (attr(r, 'Type').endsWith('/notesSlide')) r.parentNode.removeChild(r);
        zip.file(relsPathOf(newPath), serialize(rels));
      }
      const o = ct.createElementNS('http://schemas.openxmlformats.org/package/2006/content-types', 'Override');
      o.setAttribute('PartName', `/${newPath}`);
      o.setAttribute('ContentType', 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml');
      all(ct, 'Types')[0].appendChild(o);
      const rid = `rId${nextRid++}`;
      const rel = presRels.createElementNS('http://schemas.openxmlformats.org/package/2006/relationships', 'Relationship');
      rel.setAttribute('Id', rid);
      rel.setAttribute('Type', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide');
      rel.setAttribute('Target', `slides/slide${nextNum}.xml`);
      all(presRels, 'Relationships')[0].appendChild(rel);
      const sld = pres.createElementNS(attr(all(pres, 'p:presentation')[0], 'xmlns:p') || 'http://schemas.openxmlformats.org/presentationml/2006/main', 'p:sldId');
      sld.setAttribute('id', String(nextId++));
      sld.setAttribute('r:id', rid);
      const after = op.after ? slideAt(op.after, k) : src;
      list.insertBefore(sld, after.nextSibling);
      nextNum += 1;
    } else if (op.op === 'delete') {
      const s = slideAt(op.slide, k);
      list.removeChild(s);
    } else if (op.op === 'move') {
      const s = slideAt(op.slide, k);
      list.removeChild(s);
      const ref = order()[op.to - 1] ?? null;
      list.insertBefore(s, ref);
    } else if (op.op === 'setText') {
      const path = pathOf(slideAt(op.slide, k));
      const doc = await slideDoc(path);
      const shapes = pptxShapes(doc);
      const sh = shapes.find((x) => x.name === op.shape || x.id === String(op.shape)) ?? (typeof op.shape === 'number' ? shapes[op.shape] : undefined);
      if (!sh || !sh.paras.length) fail(`第 ${k + 1} 个操作：第 ${op.slide} 页没有叫「${op.shape}」的文本框（先用 outline 看形状名）`);
      const txBody = child(sh.node, 'p:txBody');
      const protos = sh.paras.map((p) => p.cloneNode(true));
      for (const p of sh.paras) txBody.removeChild(p);
      for (const [i, item] of (op.paragraphs ?? []).entries()) {
        // 没写 level 就是一级要点（0）；不然沿用下标会把后面的普通段落错拿成二级样板
        const want = String(typeof item === 'object' && item.level !== undefined ? item.level : 0);
        const lvlOf = (q) => attr(child(q, 'a:pPr'), 'lvl') || '0';
        // 有指定层级时，优先拿模板里同层级的段落当样板（项目符号、缩进、字号跟着层级走）
        const proto = protos.find((q) => lvlOf(q) === want) || protos[Math.min(i, protos.length - 1)];
        const p = proto.cloneNode(true);
        const firstR = all(p, 'a:r')[0];
        const rPr = firstR ? child(firstR, 'a:rPr') : child(p, 'a:endParaRPr');
        for (const n of elems(p)) if (n.nodeName !== 'a:pPr' && n.nodeName !== 'a:endParaRPr') p.removeChild(n);
        const end = child(p, 'a:endParaRPr');
        const spec = typeof item === 'string' ? { text: item } : item;
        if (spec.level !== undefined) {
          let pPr = child(p, 'a:pPr');
          if (!pPr) { pPr = doc.createElementNS(p.namespaceURI, 'a:pPr'); p.insertBefore(pPr, p.firstChild); }
          pPr.setAttribute('lvl', String(spec.level));
        }
        const r = doc.createElementNS(p.namespaceURI, 'a:r');
        if (rPr) {
          const c = rPr.cloneNode(true);
          if (c.nodeName === 'a:endParaRPr') {
            const n = doc.createElementNS(p.namespaceURI, 'a:rPr');
            for (const a of Array.from(c.attributes)) n.setAttribute(a.name, a.value);
            for (const ch of elems(c)) n.appendChild(ch.cloneNode(true));
            r.appendChild(n);
          } else r.appendChild(c);
          if (spec.bold !== undefined) child(r, 'a:rPr').setAttribute('b', spec.bold ? '1' : '0');
        }
        const t = doc.createElementNS(p.namespaceURI, 'a:t');
        t.appendChild(doc.createTextNode(spec.text ?? ''));
        r.appendChild(t);
        p.insertBefore(r, end);
        txBody.appendChild(p);
      }
    } else if (op.op === 'replaceAll') {
      let hits = 0;
      for (const s of order()) {
        const doc = await slideDoc(pathOf(s));
        for (const p of all(doc, 'a:p')) {
          const ts = all(p, 'a:t');
          const text = ts.map((t) => t.textContent).join('');
          if (!text.includes(op.find)) continue;
          const single = ts.find((t) => t.textContent.includes(op.find));
          if (single) {
            for (const t of ts) if (t.textContent.includes(op.find)) { const v = t.textContent.split(op.find).join(op.replace ?? ''); while (t.firstChild) t.removeChild(t.firstChild); t.appendChild(doc.createTextNode(v)); }
          } else {
            ts.forEach((t, i) => { while (t.firstChild) t.removeChild(t.firstChild); t.appendChild(doc.createTextNode(i === 0 ? text.split(op.find).join(op.replace ?? '') : '')); });
          }
          hits += 1;
        }
      }
      console.error(`replaceAll「${op.find}」：${hits} 处`);
    } else {
      fail(`第 ${k + 1} 个操作：不认识的 op「${op.op}」`);
    }
  }
  // 删掉不再被引用的幻灯片部件，免得 PowerPoint 报「需要修复」
  const live = new Set(order().map((s) => attr(s, 'r:id')));
  for (const r of all(presRels, 'Relationship')) {
    if (!attr(r, 'Type').endsWith('/slide') || live.has(attr(r, 'Id'))) continue;
    const path = `ppt/${attr(r, 'Target').replace(/^\/?ppt\//, '')}`;
    zip.remove(path); zip.remove(relsPathOf(path));
    for (const o of all(ct, 'Override')) if (attr(o, 'PartName') === `/${path}`) o.parentNode.removeChild(o);
    r.parentNode.removeChild(r);
  }
  for (const [path, doc] of cache) if (zip.file(path)) zip.file(path, serialize(doc));
  zip.file('ppt/presentation.xml', serialize(pres));
  zip.file('ppt/_rels/presentation.xml.rels', serialize(presRels));
  zip.file(ctPath, serialize(ct));
  await saveZip(zip, out);
}

// ---------------------------------------------------------------- XLSX（读格式；改用 exceljs）
function loadExcel() {
  const here = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  for (const p of ['/opt/xlsx/node_modules/exceljs', join(here, '../xlsx/node_modules/exceljs'), 'exceljs']) {
    try { return require(p); } catch { /* 下一个 */ }
  }
  return null;
}

async function inspectXlsx(file) {
  const ExcelJS = loadExcel();
  const L = [`# 格式说明：${basename(file)}（Excel）`, ''];
  if (!ExcelJS) { L.push('（没有 exceljs，只能看页面图）'); return L.join('\n'); }
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  for (const ws of wb.worksheets) {
    L.push(`## 工作表「${ws.name}」：${ws.rowCount} 行 × ${ws.columnCount} 列`);
    const widths = [];
    for (let c = 1; c <= Math.min(ws.columnCount, 15); c++) widths.push(`${ws.getColumn(c).letter}=${round1(ws.getColumn(c).width ?? 8.43)}`);
    if (widths.length) L.push(`- 列宽：${widths.join('，')}`);
    const merges = (ws.model?.merges ?? []).slice(0, 12);
    if (merges.length) L.push(`- 合并单元格：${merges.join('，')}`);
    const view = ws.views?.[0];
    if (view?.state === 'frozen') L.push(`- 冻结窗格：前 ${view.ySplit ?? 0} 行、前 ${view.xSplit ?? 0} 列`);
    if (ws.pageSetup?.orientation) L.push(`- 打印：${ws.pageSetup.orientation === 'landscape' ? '横向' : '纵向'}${ws.pageSetup.fitToPage ? '，缩放到一页' : ''}`);
    if (ws.autoFilter) L.push(`- 筛选：${typeof ws.autoFilter === 'string' ? ws.autoFilter : JSON.stringify(ws.autoFilter)}`);
    L.push('- 前几行（值 · 字体 · 填充 · 数字格式）：');
    for (let r = 1; r <= Math.min(ws.rowCount, 8); r++) {
      const row = ws.getRow(r);
      const cells = [];
      let lastFmt = '';
      row.eachCell({ includeEmpty: false }, (cell) => {
        if (cells.length >= 6) return;
        const f = cell.font ?? {};
        const fill = cell.fill?.fgColor?.argb ? `底色#${cell.fill.fgColor.argb.slice(-6)}` : '';
        const fmt = [f.name, f.size ? `${f.size}pt` : '', f.bold ? '加粗' : '', fill, cell.numFmt ? `格式${cell.numFmt}` : ''].filter(Boolean).join(' ');
        const v = cell.formula ? `=${cell.formula}` : cell.text;
        // 同一行格式相同的单元格只写一次格式，省 token
        cells.push(`${cell.address}「${clip(v, 16)}」${fmt && fmt !== lastFmt ? `(${fmt})` : ''}`);
        lastFmt = fmt;
      });
      if (cells.length) L.push(`  - 第 ${r} 行${row.height ? `（行高 ${row.height}）` : ''}：${cells.join('；')}`);
    }
    L.push('');
  }
  L.push(HOWTO.xlsx);
  return L.join('\n');
}

// ---------------------------------------------------------------- 渲染
function render(file, outdir, maxPages = 6) {
  mkdirSync(outdir, { recursive: true });
  const kind = kindOf(file);
  let pdf = file;
  if (kind !== 'pdf') {
    const profile = join(tmpdir(), `fc-office-profile-${process.pid}-${Date.now()}`);
    const filter = kind === 'xlsx' ? 'pdf:calc_pdf_Export:{"SinglePageSheets":{"type":"boolean","value":"true"}}' : 'pdf';
    execFileSync('soffice', ['--headless', '--norestore', '--nolockcheck', `-env:UserInstallation=file://${profile}`, '--convert-to', filter, '--outdir', outdir, file], { stdio: 'ignore', timeout: 120_000 });
    rmSync(profile, { recursive: true, force: true });
    pdf = join(outdir, `${basename(file, extname(file))}.pdf`);
    if (!existsSync(pdf)) fail('LibreOffice 没有导出 PDF');
  }
  let total = 0;
  try {
    const info = execFileSync('pdfinfo', [pdf], { encoding: 'utf8', timeout: 30_000 });
    total = Number((info.match(/^Pages:\s+(\d+)/m) ?? [])[1] ?? 0);
  } catch { /* 页数未知 */ }
  for (const f of readdirSync(outdir)) if (/^page-\d+\.png$/.test(f)) rmSync(join(outdir, f));
  execFileSync('pdftoppm', ['-png', '-scale-to-x', '1100', '-scale-to-y', '-1', '-f', '1', '-l', String(maxPages), pdf, join(outdir, 'page')], { timeout: 120_000 });
  const pages = readdirSync(outdir).filter((f) => /^page-\d+\.png$/.test(f)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
  const renamed = pages.map((f) => { const n = Number(f.match(/\d+/)[0]); const to = `page-${n}.png`; if (f !== to) renameSync(join(outdir, f), join(outdir, to)); return join(outdir, to); });
  if (kind !== 'pdf' && pdf !== file) rmSync(pdf, { force: true });
  return { total: total || renamed.length, pages: renamed };
}

// ---------------------------------------------------------------- 对比
async function docxFormatFacts(file) {
  const m = await docxModel(file);
  const sec = await docxSection(m);
  const fonts = new Set();
  for (const r of all(m.body, 'w:rFonts')) for (const a of ['w:eastAsia', 'w:ascii', 'w:hAnsi']) if (attr(r, a)) fonts.add(attr(r, a));
  const usedStyles = new Set(all(m.body, 'w:pStyle').map((s) => attr(s, 'w:val')));
  return { sec, fonts, usedStyles, styleIds: new Set(m.styleMap.keys()), defaults: m.defaults };
}

async function compare(tpl, out) {
  const issues = [];
  const add = (level, msg) => issues.push({ level, msg });
  const kt = kindOf(tpl);
  const ko = kindOf(out);
  if (kt !== ko) return { kind: ko, issues: [{ level: 'minor', msg: `模板是 ${kt}，成品是 ${ko}，跳过格式对比` }] };
  if (kt === 'docx') {
    const a = await docxFormatFacts(tpl);
    const b = await docxFormatFacts(out);
    if (a.sec.orient !== b.sec.orient) add('blocking', `页面方向不同：模板${a.sec.orient}，成品${b.sec.orient}`);
    if (Math.abs(a.sec.w - b.sec.w) > 0.3 || Math.abs(a.sec.h - b.sec.h) > 0.3) add('blocking', `纸张不同：模板 ${a.sec.paper}，成品 ${b.sec.paper}`);
    if (a.sec.margins && b.sec.margins) {
      const diff = ['top', 'bottom', 'left', 'right'].filter((k) => Math.abs(a.sec.margins[k] - b.sec.margins[k]) > 0.5);
      if (diff.length) add('blocking', `页边距不同：模板 上${a.sec.margins.top}/下${a.sec.margins.bottom}/左${a.sec.margins.left}/右${a.sec.margins.right}cm，成品 上${b.sec.margins.top}/下${b.sec.margins.bottom}/左${b.sec.margins.left}/右${b.sec.margins.right}cm`);
    }
    if (a.sec.headers.length && !b.sec.headers.length) add('blocking', '模板有页眉 / 页脚，成品没有');
    const df = (d) => [d.eastAsia, d.ascii, d.size].join('|');
    if (df(a.defaults) !== df(b.defaults)) add('blocking', `文档默认字体不同：模板「${fmtRun(a.defaults) || '默认'}」，成品「${fmtRun(b.defaults) || '默认'}」（多半是重新生成而不是在模板上改）`);
    const foreignFonts = [...b.fonts].filter((f) => !a.fonts.has(f));
    if (foreignFonts.length) add('minor', `成品用了模板里没有的字体：${foreignFonts.slice(0, 6).join('、')}`);
    // 模板里要填的空格：一个都没填 → blocking；部分没填 → 提示
    const [ma, mb] = [await docxModel(tpl), await docxModel(out)];
    const slots = docxFillSlots(ma);
    if (slots.length) {
      const tablesB = mb.blocks.filter((n) => n.nodeName === 'w:tbl');
      const tablesA = ma.blocks.filter((n) => n.nodeName === 'w:tbl');
      const empty = slots.filter((s) => {
        const tIdx = tablesA.indexOf(ma.blocks[s.at]);
        const tb = tablesB[tIdx];
        if (!tb) return true;
        const tr = elems(tb).filter((r) => r.nodeName === 'w:tr')[s.row];
        const tc = elems(tr).filter((c) => c.nodeName === 'w:tc')[s.col];
        return !tc || !docxText(tc).trim();
      });
      const names = empty.map((s) => s.label || `表格[${s.at}] 第${s.row}行第${s.col}列`).slice(0, 8).join('、');
      if (empty.length === slots.length) add('blocking', `模板表格里要填的 ${slots.length} 个空格一个都没填（${names}）：用 setCell 填上`);
      else if (empty.length) add('minor', `模板表格里还有 ${empty.length} 个空格没填：${names}`);
    }
    if (docxText(ma.body).replace(/\s/g, '') === docxText(mb.body).replace(/\s/g, '')) add('blocking', '成品的文字和模板完全一样，内容没有写进去');
    const foreignStyles = [...b.usedStyles].filter((s) => s && !a.styleIds.has(s));
    if (foreignStyles.length) add('blocking', `成品用了模板里没有的段落样式：${foreignStyles.slice(0, 6).join('、')}`);
  } else if (kt === 'pptx') {
    const a = await pptxModel(tpl);
    const b = await pptxModel(out);
    if (Math.abs(a.cx - b.cx) > 36000 || Math.abs(a.cy - b.cy) > 36000) add('blocking', `幻灯片尺寸不同：模板 ${emuCm(a.cx)}×${emuCm(a.cy)}cm，成品 ${emuCm(b.cx)}×${emuCm(b.cy)}cm`);
    const themeFonts = async (m) => { const t = await readPart(m.zip, 'ppt/theme/theme1.xml'); return ['a:majorFont', 'a:minorFont'].map((tag) => attr(child(all(t, tag)[0] ?? null, 'a:latin'), 'typeface')).join('|'); };
    if ((await themeFonts(a)) !== (await themeFonts(b))) add('blocking', '主题字体和模板不同（多半是重新生成而不是在模板上改）');
    const layoutsA = new Set();
    for (const s of a.slides) layoutsA.add(await slideLayoutName(a, s.path));
    const foreign = [];
    for (const s of b.slides) { const n = await slideLayoutName(b, s.path); if (n && !layoutsA.has(n) && !foreign.includes(n)) foreign.push(n); }
    if (foreign.length && layoutsA.size > 1) add('minor', `成品用了模板没用过的版式：${foreign.join('、')}`);
  } else if (kt === 'xlsx') {
    const ExcelJS = loadExcel();
    if (ExcelJS) {
      const [wa, wb] = [new ExcelJS.Workbook(), new ExcelJS.Workbook()];
      await wa.xlsx.readFile(tpl); await wb.xlsx.readFile(out);
      const missing = wa.worksheets.map((w) => w.name).filter((n) => !wb.getWorksheet(n));
      if (missing.length) add('minor', `模板的工作表成品里没有：${missing.join('、')}`);
      const sa = wa.worksheets[0]; const sb = wb.getWorksheet(sa?.name) ?? wb.worksheets[0];
      if (sa && sb) {
        const diffCols = [];
        for (let c = 1; c <= Math.min(sa.columnCount, 20); c++) {
          const x = sa.getColumn(c).width ?? 8.43; const y = sb.getColumn(c).width ?? 8.43;
          if (Math.abs(x - y) > 3) diffCols.push(sa.getColumn(c).letter);
        }
        if (diffCols.length) add('minor', `「${sa.name}」这些列的列宽和模板差别较大：${diffCols.join('、')}`);
        const fa = sa.getRow(1).getCell(1).font?.name; const fb = sb.getRow(1).getCell(1).font?.name;
        if (fa && fb && fa !== fb) add('minor', `表头字体不同：模板 ${fa}，成品 ${fb}`);
      }
    }
  }
  return { kind: kt, issues };
}

// ---------------------------------------------------------------- 给模型看的用法
const HOWTO = {
  docx: [
    '## 怎么照这个模板做',
    '- **在原文件上改，不要从零生成**：从零生成会丢掉样式表、页眉页脚、编号、页面设置。',
    '- `node /opt/office/template.mjs outline <模板>` 看每一块的编号 [i]，再写 ops.json，然后：',
    '  `node /opt/office/template.mjs edit <模板> ops.json /workspace/dist/<文件名>.docx`',
    '- ops 是数组（编号永远指 outline 里的原始编号）：',
    '  - `{"op":"setText","at":5,"text":"新内容"}`：换掉一段文字，保留这段的样式和字体',
    '  - `{"op":"insertAfter","at":5,"like":6,"paragraphs":["第一段","第二段"]}`：在 [5] 后面插入段落，格式照抄 [6]',
    '  - `{"op":"insertAfter","at":8,"table":{"like":9,"header":["列1","列2"],"rows":[["a","b"]]}}`：照 [9] 的表格样式插一个新表',
    '  - `{"op":"fillTable","at":9,"rows":[["a","b"],["c","d"]]}`：保留表头，按原来的数据行格式填数据',
    '  - `{"op":"setCell","at":9,"row":1,"col":2,"text":"…"}`、`{"op":"delete","from":10,"to":12}`、`{"op":"replaceAll","find":"{{姓名}}","replace":"张三"}`',
    '  - 段落可以写成 `{"runs":[{"text":"加粗部分","bold":true},{"text":"普通部分"}]}`',
    '  - 段落 / setText 可带格式：`"align":"center|left|right|justify"`、`"firstLineChars":2`（首行缩进 2 字）、`"lineSpacing":1.5`、`"spaceBeforePt":6`、`"spaceAfterPt":6`、`"indentLeftCm":1`、`"pageBreakBefore":true`；',
    '    文字格式 `"bold"`、`"font":"Consolas"`、`"size":10.5`（pt）、`"color":"333333"` 写在段落上对整段生效，写在 run 上只对这段文字生效。',
    '  - 新段落默认照抄 like 指向的**模板原始段落**的格式；模板没有合适的样板时用上面的格式参数调，**不要自己改 XML**。',
    '- 用法全在这里，**不要读 /opt/office/template.mjs 的源码**（浪费轮数）。',
  ].join('\n'),
  pptx: [
    '## 怎么照这个模板做',
    '- **在原文件上改，不要用 pptxgenjs 从零生成**：从零生成会丢掉母版、版式、主题配色和字体。用法全在这里，不要读 template.mjs 源码。',
    '- `node /opt/office/template.mjs outline <模板>` 看每页的形状名，写 ops.json，然后：',
    '  `node /opt/office/template.mjs edit <模板> ops.json /workspace/dist/<文件名>.pptx`',
    '- ops 按顺序执行，页码指**当时**的页序（从 1 开始）：',
    '  - `{"op":"duplicate","slide":2}`：复制第 2 页插在它后面（需要更多同款内容页时用）',
    '  - `{"op":"setText","slide":3,"shape":"标题 1","paragraphs":["新标题"]}`：换文字，保留字体字号和项目符号；`{"text":"…","level":1}` 是二级要点',
    '  - `{"op":"delete","slide":5}`、`{"op":"move","slide":4,"to":2}`、`{"op":"replaceAll","find":"XX公司","replace":"…"}`',
  ].join('\n'),
  xlsx: [
    '## 怎么照这个模板做',
    '- **在原文件上填，不要新建工作簿**：用 exceljs 读模板、改单元格的值、另存，样式 / 列宽 / 合并 / 冻结都会保留：',
    "  `const ExcelJS = require('/opt/xlsx/node_modules/exceljs'); const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile('<模板>');`",
    "  `wb.getWorksheet('表名').getCell('B3').value = 123; await wb.xlsx.writeFile('/workspace/dist/<文件名>.xlsx');`",
    '- 新增数据行时复制模板数据行的样式：`row.getCell(c).style = templateRow.getCell(c).style`。',
  ].join('\n'),
};

// ---------------------------------------------------------------- 入口
async function inspect(file) {
  const kind = kindOf(file);
  if (kind === 'docx') return inspectDocx(file);
  if (kind === 'pptx') return inspectPptx(file);
  if (kind === 'xlsx') return inspectXlsx(file);
  if (kind === 'pdf') return `# 格式说明：${basename(file)}（PDF）\n\nPDF 没有可编辑的样式表，请看页面图（.pages/ 目录）来模仿版式；需要文字用 \`pdftotext -layout\`。`;
  if (kind === 'legacy') return `# 格式说明：${basename(file)}\n\n这是旧格式文件。先转成新格式再处理：\`soffice --headless --convert-to docx|pptx|xlsx --outdir /tmp <文件>\`，然后对转出来的文件运行 inspect / outline / edit。页面图在 .pages/ 目录。`;
  return `# ${basename(file)}：不支持的格式`;
}

const USAGE = '用法：template.mjs prepare|inspect|render|outline|edit|compare …（见文件头注释）';

async function main() {
  const [cmd, a, b, c] = process.argv.slice(2);
  if (!cmd || !a) fail(USAGE);
  if (!existsSync(a)) fail(`找不到文件：${a}`);
  if (cmd === 'inspect') {
    console.log(await inspect(a));
  } else if (cmd === 'render') {
    if (!b) fail(USAGE);
    console.log(JSON.stringify(render(a, b, Number(c) || 6)));
  } else if (cmd === 'prepare') {
    // 渲染失败不影响格式说明（反之亦然）
    const result = { file: a, pages: [], total: 0, format: '' };
    try { const r = render(a, `${a}.pages`, Number(b) || 6); result.pages = r.pages; result.total = r.total; } catch (e) { result.renderError = String(e.message ?? e).slice(0, 200); }
    try { writeFileSync(`${a}.format.md`, await inspect(a)); result.format = `${a}.format.md`; } catch (e) { result.inspectError = String(e.message ?? e).slice(0, 200); }
    console.log(JSON.stringify(result));
  } else if (cmd === 'outline') {
    const kind = kindOf(a);
    if (kind === 'docx') console.log(docxBlockLines(await docxModel(a)).lines.join('\n'));
    else if (kind === 'pptx') console.log((await pptxOutlineLines(await pptxModel(a))).join('\n'));
    else console.log(await inspect(a));
  } else if (cmd === 'edit') {
    if (!b || !c) fail('用法：template.mjs edit <模板> <ops.json> <输出文件>');
    let ops;
    try { ops = JSON.parse(readFileSync(b, 'utf8')); } catch (e) { fail(`ops.json 不是合法 JSON：${e.message}`); }
    if (!Array.isArray(ops)) fail('ops.json 必须是数组');
    const kind = kindOf(a);
    if (kind === 'docx') { const log = await editDocx(a, ops, c); for (const l of log) console.error(l); }
    else if (kind === 'pptx') await editPptx(a, ops, c);
    else fail('edit 只支持 .docx / .pptx；xlsx 用 exceljs 读模板再写（见 inspect 输出最后的说明）');
    // 给 FinalCheck 的标记：成品是照哪个模板做的（验收时据此做格式对比）
    if (existsSync('/workspace/.fcloud')) {
      try { writeFileSync('/workspace/.fcloud/template-used.json', JSON.stringify({ template: resolve(a), output: resolve(c) })); } catch { /* 只是标记 */ }
    }
    console.log(`已生成 ${c}（共执行 ${ops.length} 个操作）。用 render 命令出页面图，再和模板的页面图对照。`);
  } else if (cmd === 'compare') {
    if (!b || !existsSync(b)) fail('用法：template.mjs compare <模板> <成品>');
    console.log(JSON.stringify(await compare(a, b)));
  } else {
    fail(USAGE);
  }
}

if (process.argv[1] && basename(process.argv[1]) === 'template.mjs') {
  main().catch((e) => fail(e?.stack ?? String(e)));
}

export { compare, editDocx, editPptx, inspect, kindOf };
