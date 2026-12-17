// Office 文档验收（issue #44）：docx / xlsx。
//
// 与网页验收（#40）共用同一套 BrowserVerifyReport（checks / viewports / summary），
// 这样 lifecycle 不用为文档类型再写一条分支，前端也只认 checks + screenshots。
//
// 两层校验：
//   1. **解析回读**：docx 用 unzip + XML 数段落 / 表格；xlsx 用 unzip + sheet XML 查错误值。
//      这一步不依赖 LibreOffice，能抓到「文件其实是空壳 / 损坏」。
//   2. **渲染预览**：soffice 转首张文档页 / 工作表，再由 pdftoppm 输出 PNG，
//      作为 screenshots 给卡片用。渲染失败记一条 verify.infra，保留文档产物。
//
// 命令安全（三道防线，互不替代）：
//   1. 文件名白名单：只允许中英文 / 数字 / 空格 / . _ ( ) -，直接拒绝换行、引号、$、反引号等；
//   2. 路径校验：复用 resolveWorkspacePath，不允许越出 /workspace；
//   3. **不接受任何拼接**：文件名通过 Sandbox.exec 的 env 传进沙箱，shell 命令串全是常量。
//      沙箱里的脚本只读 $FCLOUD_DOC 变量——外部输入永远不进命令文本。
import { randomUUID } from 'node:crypto';
import type { Sandbox } from '@fcloud/shared';
import { resolveWorkspacePath } from '../sandbox/paths.js';
import type { BrowserVerifyReport, VerifyCheck } from './report.js';
import { summarize } from './report.js';

/** 单条检查的耗时回调（与 #40 的 VerifyProgress 同形）。 */
export type DocxProgress = (e: { name: string; summary: string; ok: boolean; durationMs: number }) => void;

export interface OfficeVerifyOptions {
  sandbox: Sandbox;
  /** 产物目录，默认 /workspace/dist。 */
  artifactDir?: string;
  /** 相对 artifactDir 的文件名，例如 '周报.docx'。 */
  file: string;
  kind: 'docx' | 'xlsx';
  onProgress?: DocxProgress;
  timeoutMs?: number;
}

/**
 * 文件名白名单：只允许「中英文、数字、空格、点、下划线、括号、连字符」。
 *
 * 为什么需要它（即使文件名不拼进命令）：文件名来自 agent，模型输出不可控；
 * 明显不合法的名字（带换行 / 分号 / $ / 反引号）直接判产物不合法，比事后转义更可靠。
 */
const SAFE_FILENAME = /^[\p{L}\p{N} ._()\-]+$/u;

/** 校验并返回绝对路径；非法文件名直接抛错（由 lifecycle 记成产物不合法）。 */
export function resolveDocumentPath(artifactDir: string, file: string): string {
  const name = file.trim();
  if (!name || !SAFE_FILENAME.test(name)) {
    throw new Error(`产物文件名含不支持的字符：${JSON.stringify(name).slice(0, 80)}`);
  }
  return resolveWorkspacePath(`${artifactDir}/${name}`);
}

/** 解析结果（脚本输出 JSON，字段可缺省）。 */
interface ParseResult {
  /** docx：段落数。 */
  paragraphs?: number;
  /** docx：表格数。 */
  tables?: number;
  /** docx：总宽小得离谱的表格（第几个表格、总宽 dxa）。 */
  narrow?: Array<{ index: number; width: number }>;
  /** xlsx：工作表名列表。 */
  sheets?: string[];
  /** xlsx：非空单元格总数（判断是不是空文件）。 */
  cells?: number;
  /** xlsx：错误值（#REF! / #DIV/0! 等）。 */
  errors?: string[];
  /** 解析脚本自身的错误。 */
  error?: string;
}

/**
 * docx 结构探针脚本（**常量**，不含任何外部输入）。
 *
 * docx 就是 zip：正文在 word/document.xml，段落是 <w:p>，表格是 <w:tbl>。
 * 文件名从 $FCLOUD_DOC 读，脚本自己不做任何字符串插值。
 */
const DOCX_PROBE_SCRIPT = [
  'set -e',
  'f="$FCLOUD_DOC"',
  'if [ -z "$f" ] || [ ! -s "$f" ]; then echo \'{"error":"文件不存在或为空"}\'; exit 0; fi',
  'xml=$(unzip -p "$f" word/document.xml 2>/dev/null) || { echo \'{"error":"不是有效的 docx（缺少 word/document.xml）"}\'; exit 0; }',
  'p=$(printf %s "$xml" | grep -o "<w:p[ >]" | wc -l | tr -d " ")',
  't=$(printf %s "$xml" | grep -o "<w:tbl[ >]" | wc -l | tr -d " ")',
  // 3.24 窄表格：按 <w:tblGrid> 里各列宽（dxa，1 cm = 567）求和，总宽 < 2000（约 3.5 cm）且至少两列的表格记下「第几个:总宽」。
  // 不看单列宽：模板里合并单元格的布局表常有 0.5 cm 的细列，是正常的。
  'narrow=$(printf %s "$xml" | awk \'BEGIN{RS="<";n=0;out=""} /^w:tbl[ >]/{n++;sum=0;cols=0} /^w:gridCol /{if(match($0,/w:w="[0-9]+"/)){sum+=substr($0,RSTART+5,RLENGTH-6);cols++}} /^\\/w:tblGrid>/{if(cols>=2&&sum<2000)out=out (out==""?"":",") n ":" sum} END{print out}\')',
  'echo "{\\"paragraphs\\":$p,\\"tables\\":$t,\\"narrow\\":\\"$narrow\\"}"',
].join('\n');

/**
 * xlsx 结构探针脚本（**常量**）。
 *
 * xlsx 也是 zip：工作表在 xl/worksheets/sheet*.xml；错误值（#REF! / #DIV/0! / #VALUE! /
 * #NAME? / #N/A）以 <v>#REF!</v> 或 t="e" 形式出现，直接 grep 抓出来。
 */
const XLSX_PROBE_SCRIPT = [
  'set -e',
  'f="$FCLOUD_DOC"',
  'if [ -z "$f" ] || [ ! -s "$f" ]; then echo \'{"error":"文件不存在或为空"}\'; exit 0; fi',
  'unzip -l "$f" 2>/dev/null | grep -q "xl/workbook.xml" || { echo \'{"error":"不是有效的 xlsx（缺少 xl/workbook.xml）"}\'; exit 0; }',
  'sheets=$(unzip -p "$f" xl/workbook.xml 2>/dev/null | grep -o \'name="[^"]*"\' | sed \'s/name="//; s/"$//\' | paste -sd "," -)',
  'cells=$(for s in $(unzip -Z1 "$f" "xl/worksheets/sheet*.xml" 2>/dev/null); do unzip -p "$f" "$s"; done | grep -o "<c[ >]" | wc -l | tr -d " ")',
  // 错误值有两种存在形态，都要抓（实测 exceljs 把 "#REF!" 当普通字符串写进 sharedStrings）：
  //   1. 真正的错误单元格：<c r="B1" t="e"><v>#REF!</v></c> —— 在 sheet XML 里
  //   2. 文本形态的错误值：字符串池 sharedStrings.xml 里出现 <t>#REF!</t>
  //      （agent 有时直接把错误文本写进单元格，用户看到的同样是错误）
  'errs=$( { for s in $(unzip -Z1 "$f" "xl/worksheets/sheet*.xml" 2>/dev/null); do unzip -p "$f" "$s"; done; unzip -p "$f" xl/sharedStrings.xml 2>/dev/null; } | grep -o "#[A-Z/0-9!?]*[!?]" | sort -u | paste -sd "," -)',
  'echo "{\\"sheets\\":[\\"$(printf %s "$sheets" | sed \'s/,/\\",\\"/g\')\\"],\\"cells\\":$cells,\\"errors\\":\\"$errs\\"}"',
].join('\n');

/**
 * 渲染脚本（**常量**）：Writer 取第一页；Calc 先将每个工作表映射为一页，再取第一张。
 * 输入路径与输出目录都从环境变量读，命令里没有任何拼接。
 */
const RENDER_SCRIPT = [
  'set -e',
  'src="$FCLOUD_DOC"',
  'out="$FCLOUD_OUT"',
  'soffice --headless --norestore --nolockcheck -env:UserInstallation="file://$out/profile" --convert-to "$FCLOUD_PDF_FILTER" --outdir "$out" "$src"',
  'base=$(basename "$src")',
  'pdf="$out/${base%.*}.pdf"',
  // 默认宽 1200px。极窄长的表格按比例缩小到最高 2400px，避免渲染超大图片。
  'info=$(LC_ALL=C pdfinfo -f 1 -l 1 "$pdf")',
  'width=$(printf "%s\\n" "$info" | awk \'',
  '  $1 == "Page" && $2 == 1 && $3 == "size:" { w = $4; h = $6 }',
  '  $1 == "Page" && $2 == 1 && $3 == "rot:" { rotation = $4 }',
  '  END {',
  '    if (w <= 0 || h <= 0) exit 1',
  '    if (rotation == 90 || rotation == 270) { size = w; w = h; h = size }',
  '    limit = int(2400 * w / h)',
  '    if (limit < 1) exit 1',
  '    print (limit < 1200 ? limit : 1200)',
  '  }\')',
  'pdftoppm -png -scale-to-x "$width" -scale-to-y -1 -f 1 -l 1 -singlefile "$pdf" "$out/preview"',
  // 3.15.0：整份 PDF 留给预览面板（文件名固定，TS 侧不用拼原文件名）
  'cp "$pdf" "$out/full.pdf"',
  // 供 xlsx 检查「公式计算后」的错误值（exceljs 写出的公式没有缓存值，
  // 静态 XML 里看不到 #DIV/0!；LibreOffice 导出 PDF 时会算出来）。
  'pdftotext "$pdf" "$out/text.txt"',
].join('\n');

/** 预览 PDF 最多导出几页（长文档只给前面这些页预览，原文件照常完整下载）。 */
export const PREVIEW_PDF_MAX_PAGES = 60;
/** 预览 PDF 超过这个大小就不上传（只留首页图）。 */
export const PREVIEW_PDF_MAX_BYTES = 25 * 1024 * 1024;

const PDF_FILTER = {
  // 3.15.0：导出全文（以前只导第 1 页）——预览面板要能翻看全部页。上限 PREVIEW_PDF_MAX_PAGES 页。
  docx: `pdf:writer_pdf_Export:{"PageRange":{"type":"string","value":"1-${PREVIEW_PDF_MAX_PAGES}"}}`,
  // xlsx 导出全部工作表（每表一页）：预览仍只取第 1 页，但 pdftotext 能扫描所有表的计算错误。
  xlsx: 'pdf:calc_pdf_Export:{"SinglePageSheets":{"type":"boolean","value":"true"}}',
};

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** 文件头是不是 `%PDF-`。 */
export function isPdf(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 5 && Buffer.from(bytes.buffer, bytes.byteOffset, 5).toString('latin1') === '%PDF-';
}

/** 把脚本输出解析成结构化结果；坏 JSON 当成解析失败。 */
export function parseProbeOutput(stdout: string, kind: 'docx' | 'xlsx'): ParseResult {
  const line = stdout.trim().split('\n').filter((l) => l.trim() !== '').at(-1) ?? '';
  if (!line) return { error: '解析脚本没有输出' };
  try {
    const raw = JSON.parse(line) as Record<string, unknown>;
    if (typeof raw.error === 'string') return { error: raw.error };
    if (kind === 'docx') {
      return {
        paragraphs: typeof raw.paragraphs === 'number' ? raw.paragraphs : 0,
        tables: typeof raw.tables === 'number' ? raw.tables : 0,
        narrow: typeof raw.narrow === 'string'
          ? raw.narrow.split(',').map((pair) => pair.split(':').map(Number)).filter(([i, w]) => Number.isFinite(i) && Number.isFinite(w)).map(([index, width]) => ({ index: index!, width: width! }))
          : [],
      };
    }
    const sheets = Array.isArray(raw.sheets) ? raw.sheets.filter((s): s is string => typeof s === 'string' && s !== '') : [];
    const errors = typeof raw.errors === 'string'
      ? raw.errors.split(',').map((s) => s.trim()).filter((s) => s !== '')
      : [];
    return { sheets, cells: typeof raw.cells === 'number' ? raw.cells : 0, errors };
  } catch {
    return { error: '解析结果不是合法 JSON' };
  }
}

/** docx 的结构检查（解析失败 / 空文档 / 段落数）。 */
export function checksForDocx(result: ParseResult): VerifyCheck[] {
  if (result.error) {
    return [{ name: 'verify.docx.parse', ok: false, detail: `Word 文件打不开：${result.error}` }];
  }
  const paragraphs = result.paragraphs ?? 0;
  const tables = result.tables ?? 0;
  const checks: VerifyCheck[] = [
    {
      name: 'verify.docx.parse',
      ok: paragraphs > 0,
      detail: paragraphs > 0
        ? `Word 文件可以正常打开（${paragraphs} 个段落${tables > 0 ? `、${tables} 个表格` : ''}）`
        : 'Word 文件里没有任何段落，可能是空文档',
    },
  ];
  const narrow = result.narrow ?? [];
  if (tables > 0) {
    checks.push({
      name: 'verify.docx.tables',
      ok: narrow.length === 0,
      detail: narrow.length === 0
        ? '表格宽度正常'
        : `有 ${narrow.length} 个表格窄得没法看（${narrow.slice(0, 4).map((t) => `第 ${t.index} 个表格总宽 ${(t.width / 567).toFixed(1)} cm`).join('；')}），文字会被挤成一个字一行。`
          + '修法：**删掉这些表格，用 template.mjs edit 的 insert 操作 `table` 重建**（不带 like 时自动占满正文宽、单线框、表头加粗、列宽按内容分配）：'
          + '`{"op":"insertAfter","at":<编号>,"table":{"header":["列1","列2"],"rows":[["a","b"]]}}`。'
          + '**不要手写 / 手改 XML**：不要再拼 <w:tbl>、<w:tblW>、<w:gridCol>、<w:tcW>，也不要自己算 dxa 列宽——'
          + '这些单位很容易算错，正是表格只剩一条的原因。',
    });
  }
  return checks;
}

/** xlsx 的结构检查（工作表、非空单元格、错误值）。 */
export function checksForXlsx(result: ParseResult): VerifyCheck[] {
  if (result.error) {
    return [{ name: 'verify.xlsx.parse', ok: false, detail: `Excel 文件打不开：${result.error}` }];
  }
  const sheets = result.sheets ?? [];
  const cells = result.cells ?? 0;
  const errors = result.errors ?? [];

  return [
    {
      name: 'verify.xlsx.sheets',
      ok: sheets.length > 0 && cells > 0,
      detail: sheets.length === 0
        ? 'Excel 文件里没有工作表'
        : cells === 0
          ? `工作表「${sheets[0]}」是空的`
          : `Excel 文件可以正常打开（${sheets.length} 个工作表：${sheets.slice(0, 3).join('、')}${sheets.length > 3 ? '…' : ''}）`,
    },
    {
      name: 'verify.xlsx.errors',
      ok: errors.length === 0,
      detail: errors.length === 0 ? '没有公式错误值' : `表格里有错误值：${errors.slice(0, 5).join('、')}`,
    },
  ];
}

/** 在沙箱里跑一个常量脚本，输入通过环境变量传入（不拼命令）。 */
async function runScript(
  sandbox: Sandbox,
  scriptPath: string,
  script: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  await sandbox.writeFile(scriptPath, script);
  const res = await sandbox.exec(`sh "$FCLOUD_SCRIPT"`, {
    cwd: '/workspace',
    timeoutMs,
    env: { ...env, FCLOUD_SCRIPT: scriptPath },
  });
  return { exitCode: res.exitCode, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/**
 * 把文档渲染成首屏 PNG。
 * 返回图片字节；渲染工具缺失 / 失败时返回 { error }，由调用方记成 infra check。
 */
async function renderDocumentPreview(opts: {
  sandbox: Sandbox;
  file: string;
  kind: OfficeVerifyOptions['kind'];
  timeoutMs?: number;
}): Promise<{ png: Uint8Array; width: number; height: number; text: string; pdf?: Uint8Array } | { error: string }> {
  const dir = `/tmp/fcloud-office-preview-${randomUUID()}`;
  try {
    const res = await runScript(opts.sandbox, `${dir}/render.sh`, RENDER_SCRIPT, {
      FCLOUD_DOC: opts.file, FCLOUD_OUT: dir, FCLOUD_PDF_FILTER: PDF_FILTER[opts.kind],
    }, opts.timeoutMs ?? 180_000);
    if (res.exitCode !== 0) return { error: 'LibreOffice 或 PDF 工具无法导出预览' };

    const bytes = await opts.sandbox.readFile(`${dir}/preview.png`);
    const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (png.length < 45 || !png.subarray(0, 8).equals(PNG_SIGNATURE) || png.toString('ascii', 12, 16) !== 'IHDR') {
      return { error: '没有生成有效的 PNG 预览图' };
    }
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    if (width < 1 || height < 1 || width > 1200 || height > 2401) return { error: '预览图尺寸不正确' };
    // PDF 全文（所有工作表）用于检查计算后的错误值；读不到不影响预览。
    let text = '';
    try {
      const bytes = await opts.sandbox.readFile(`${dir}/text.txt`);
      text = new TextDecoder().decode(bytes);
    } catch {
      text = '';
    }
    // 整份 PDF：读不到 / 太大 / 不像 PDF 都只是少了翻页预览，不影响验收。
    let pdf: Uint8Array | undefined;
    try {
      const raw = await opts.sandbox.readFile(`${dir}/full.pdf`);
      if (raw.byteLength > 0 && raw.byteLength <= PREVIEW_PDF_MAX_BYTES && isPdf(raw)) pdf = raw;
    } catch {
      pdf = undefined;
    }
    return { png: bytes, width, height, text, ...(pdf ? { pdf } : {}) };
  } catch {
    return { error: '沙箱未能完成预览图导出' };
  } finally {
    try {
      await opts.sandbox.exec('rm -rf -- "$FCLOUD_OUT"', { timeoutMs: 5_000, env: { FCLOUD_OUT: dir } });
    } catch {
      // 临时文件由沙箱销毁时一并清理。
    }
  }
}

/**
 * 文档验收主入口：结构解析 → 渲染预览 → 汇总成 BrowserVerifyReport。
 *
 * infra=true 只用于「验收工具本身坏了」（LibreOffice 缺失 / pdftoppm 挂了）：
 * 那时文档可能是好的，不能判失败、也不能喂回 agent 修（它修不了工具）。
 */
export async function runDocumentVerify(opts: OfficeVerifyOptions): Promise<BrowserVerifyReport> {
  const dir = opts.artifactDir ?? '/workspace/dist';
  const abs = resolveDocumentPath(dir, opts.file);
  const started = Date.now();
  const checks: VerifyCheck[] = [];
  const prefix = opts.kind === 'docx' ? 'verify.docx' : 'verify.xlsx';

  // 1. 结构解析
  const probe = await runScript(
    opts.sandbox,
    `/workspace/.fcloud-${opts.kind}-probe.sh`,
    opts.kind === 'docx' ? DOCX_PROBE_SCRIPT : XLSX_PROBE_SCRIPT,
    { FCLOUD_DOC: abs },
    60_000,
  );
  const parsed = probe.exitCode === 0
    ? parseProbeOutput(probe.stdout, opts.kind)
    : { error: `解析脚本执行失败（exit ${probe.exitCode}）` };
  const parseChecks = opts.kind === 'docx' ? checksForDocx(parsed) : checksForXlsx(parsed);
  for (const check of parseChecks) {
    checks.push(check);
    opts.onProgress?.({ name: check.name, summary: check.detail ?? '', ok: check.ok, durationMs: Date.now() - started });
  }

  // 结构都不对时不再渲染（省时间，也让失败原因聚焦在「文件本身有问题」）。
  if (parseChecks.some((check) => !check.ok)) {
    const { ok, summary } = summarize(checks);
    return { ok, checks, viewports: [], summary };
  }

  // 2. 渲染预览图
  const renderStarted = Date.now();
  const rendered = await renderDocumentPreview({ sandbox: opts.sandbox, file: abs, kind: opts.kind, timeoutMs: opts.timeoutMs });
  if ('error' in rendered) {
    const infraCheck: VerifyCheck = {
      name: 'verify.infra',
      ok: false,
      detail: `这次没能生成预览图（${rendered.error}），文档本身可以正常打开`,
    };
    checks.push(infraCheck);
    opts.onProgress?.({
      name: infraCheck.name,
      summary: infraCheck.detail ?? '',
      ok: false,
      durationMs: Date.now() - renderStarted,
    });
    const good = checks.filter((check) => check.ok);
    return { ok: true, checks, viewports: [], infra: true, summary: summarize(good).summary };
  }

  const viewport = {
    name: 'desktop' as const,
    width: rendered.width,
    height: rendered.height,
    consoleErrors: [],
    failedRequests: [],
    overflowPx: 0,
    screenshot: rendered.png,
    ...(rendered.pdf ? { pdf: rendered.pdf } : {}),
  };
  const previewCheck: VerifyCheck = { name: `${prefix}.preview`, ok: true, detail: '已生成首屏预览图' };
  checks.push(previewCheck);
  opts.onProgress?.({
    name: previewCheck.name,
    summary: previewCheck.detail ?? '',
    ok: true,
    durationMs: Date.now() - renderStarted,
  });

  // xlsx：exceljs 写出的公式单元格没有缓存值，静态 XML 探针看不到 #DIV/0! 这类
  // 「计算后」才出现的错误；这里扫描 LibreOffice 导出的 PDF 全文（所有工作表）。
  if (opts.kind === 'xlsx' && rendered.text.trim() !== '') {
    const matches = [...rendered.text.matchAll(/#(?:REF!|DIV\/0!|VALUE!|NAME\?|N\/A|NUM!|NULL!)/gi)]
      .map((m) => m[0].toUpperCase());
    const unique = [...new Set(matches)];
    const calcCheck: VerifyCheck = {
      name: 'verify.xlsx.errors.calc',
      ok: unique.length === 0,
      detail: unique.length === 0
        ? '公式计算后没有错误值'
        : `表格里有计算后的错误值：${unique.slice(0, 5).join('、')}`,
    };
    checks.push(calcCheck);
    opts.onProgress?.({
      name: calcCheck.name,
      summary: calcCheck.detail ?? '',
      ok: calcCheck.ok,
      durationMs: Date.now() - renderStarted,
    });
  }

  const { ok, summary } = summarize(checks);
  return { ok, checks, viewports: [viewport], summary };
}
