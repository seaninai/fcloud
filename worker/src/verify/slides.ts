// slides 验收（2026-12）：真实 .pptx → LibreOffice Impress 转 PDF → 页数 / 空白页 / 字号 / 预览图。
//
// 与 docx/xlsx 的区别：
//   - 导出**整份** deck（不是只导第 1 页）；
//   - 额外检查 16:9、PPTX 内部页数与 PDF 页数一致、每页非空白、中文字体；
//   - 把验收用的 PDF 复制回 dist，作为用户可下载的第二个产物。
//
// 安全：文件名只通过 env 传入沙箱脚本；命令串全是常量，不拼外部输入。
import { randomUUID } from 'node:crypto';
import type { Sandbox } from '@fcloud/shared';
import { resolveWorkspacePath } from '../sandbox/paths.js';
import type { BrowserVerifyReport, VerifyCheck } from './report.js';
import { infraFailureReport, summarize } from './report.js';

export interface SlidesVerifyOptions {
  sandbox: Sandbox;
  artifactDir?: string;
  /** 相对 artifactDir 的 .pptx 文件名。 */
  file: string;
  /** 用户原始 prompt，用来解析「约 N 页」。 */
  prompt: string;
  onProgress?: (e: { name: string; summary: string; ok: boolean; durationMs: number }) => void;
  timeoutMs?: number;
}

/** 允许中文标点（《》：！？等），只拒绝路径分隔符 / 控制字符；文件名通过 env 传入，不拼命令。 */
const UNSAFE_FILENAME = /[/\\\u0000-\u001f\u007f]/;

export function resolveSlidesPath(artifactDir: string, file: string): string {
  const name = file.trim();
  if (!name || name === '.' || name === '..' || name.length > 160 || UNSAFE_FILENAME.test(name)) {
    throw new Error(`产物文件名含不支持的字符：${JSON.stringify(name).slice(0, 80)}`);
  }
  return resolveWorkspacePath(`${artifactDir}/${name}`);
}

/**
 * 页数要求：target = 「约/共 N 页」的目标；max = 「不超过/最多 N 页」的上限。
 *
 * 注意排除「第 N 页」——否则「第 1 页是封面，总共 10 页」会被误读成 1 页。
 */
export interface PageRequirement {
  target: number | null;
  max: number | null;
}

export function parsePageRequirement(prompt: string): PageRequirement {
  const text = (prompt ?? '').trim();
  if (!text) return { target: null, max: null };
  const maxMatch = text.match(/(?:不超过|最多|至多)\s*(\d{1,2})\s*页/);
  if (maxMatch) {
    const value = Number(maxMatch[1]);
    if (Number.isInteger(value) && value >= 1 && value <= 40) return { target: null, max: value };
  }
  for (const match of text.matchAll(/(\d{1,2})\s*页/g)) {
    // 「第 1 页」是页码，不是总页数。
    if (/第\s*$/.test(text.slice(0, match.index ?? 0))) continue;
    const value = Number(match[1]);
    if (Number.isInteger(value) && value >= 1 && value <= 40) return { target: value, max: null };
  }
  return { target: null, max: null };
}

/** 兼容旧测试/调用方：只取目标页数。 */
export function parseRequestedPages(prompt: string): number | null {
  return parsePageRequirement(prompt).target;
}

/** ppt/presentation.xml 里注册的幻灯片数（<p:sldIdList> 的每个 <p:sldId>）。 */
export function parseSlideCount(presentationXml: string): number {
  return (presentationXml.match(/<p:sldId\b/g) ?? []).length;
}

/** 16:9 检查：p:sldSz 的 cx/cy。 */
export function parseSlideRatio(presentationXml: string): number | null {
  const match = presentationXml.match(/<p:sldSz\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/);
  if (!match) return null;
  const cx = Number(match[1]);
  const cy = Number(match[2]);
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || cy <= 0) return null;
  return cx / cy;
}

export function parsePdfPages(pdfinfo: string): number | null {
  const match = pdfinfo.match(/^Pages:\s+(\d+)/m);
  if (!match) return null;
  const pages = Number(match[1]);
  return Number.isInteger(pages) && pages > 0 ? pages : null;
}

/** pdffonts 的字体名列表（第一列；过滤表头与分隔线）。 */
export function parsePdfFonts(pdffonts: string): string[] {
  const lines = pdffonts.split('\n').map((line) => line.trimEnd()).filter((line) => line.trim() !== '');
  const header = lines.findIndex((line) => /^name\s+type\s+encoding/i.test(line.trim()));
  const data = header >= 0 ? lines.slice(header + 2) : lines;
  return data
    .map((line) => line.trim().split(/\s+/)[0] ?? '')
    .filter((name) => name !== '' && !/^-+$/.test(name));
}

export interface PgmImage {
  width: number;
  height: number;
  pixels: Uint8Array;
}

/** 解析 pdftoppm 输出的二进制 PGM（P5）。 */
export function parsePgm(bytes: Uint8Array): PgmImage | null {
  let pos = 0;
  const tokens: string[] = [];
  while (tokens.length < 4 && pos < bytes.length) {
    while (pos < bytes.length && (bytes[pos] === 0x20 || bytes[pos] === 0x0a || bytes[pos] === 0x0d || bytes[pos] === 0x09)) pos += 1;
    if (bytes[pos] === 0x23) {
      while (pos < bytes.length && bytes[pos] !== 0x0a) pos += 1;
      continue;
    }
    let token = '';
    while (pos < bytes.length && ![0x20, 0x0a, 0x0d, 0x09].includes(bytes[pos]!)) {
      token += String.fromCharCode(bytes[pos]!);
      pos += 1;
    }
    if (token !== '') tokens.push(token);
  }
  if (tokens[0] !== 'P5' || tokens.length < 4) return null;
  const width = Number(tokens[1]);
  const height = Number(tokens[2]);
  const max = Number(tokens[3]);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || !(max > 0 && max <= 255)) {
    return null;
  }
  if (pos >= bytes.length) return null;
  pos += 1; // 单个空白分隔符
  const size = width * height;
  if (bytes.length - pos < size) return null;
  const pixels = bytes.subarray(pos, pos + size);
  if (max !== 255) {
    // pdftoppm 的 -gray 输出是 255；这里只做兜底缩放。
    const scaled = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) scaled[i] = Math.round((pixels[i]! / max) * 255);
    return { width, height, pixels: scaled };
  }
  return { width, height, pixels };
}

/**
 * 空白页判定：以出现最多的灰度为背景，统计偏离背景超过 16 的像素占比。
 * 空白页通常 <0.05%；标题页通常 >1%。暗色主题也能用（背景是暗色）。
 */
export function isBlankPgm(image: PgmImage): boolean {
  const hist = new Uint32Array(256);
  for (const pixel of image.pixels) hist[pixel]! += 1;
  let background = 0;
  for (let i = 1; i < 256; i += 1) if (hist[i]! > hist[background]!) background = i;
  let changed = 0;
  for (const pixel of image.pixels) if (Math.abs(pixel - background) > 16) changed += 1;
  return changed / image.pixels.length < 0.005;
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export interface SlidesVerifyInput {
  pptxSlides: number;
  pdfPages: number | null;
  requestedPages: number | null;
  /** 「不超过/最多 N 页」的上限；和 requestedPages 二选一。 */
  maxPages?: number | null;
  blankPages: number[];
  fonts: string[];
  hasChineseText: boolean;
  hasNotoInPptx: boolean;
  ratio: number | null;
  pdfReady: boolean;
  previewReady: boolean;
}

/** 纯函数：把采集到的指标变成 checks（便于单测，不依赖沙箱）。 */
export function checksForSlides(input: SlidesVerifyInput): VerifyCheck[] {
  const checks: VerifyCheck[] = [];
  checks.push({
    name: 'verify.slides.open',
    ok: input.pptxSlides > 0,
    detail: input.pptxSlides > 0 ? `PowerPoint 可以正常打开（${input.pptxSlides} 页）` : 'PowerPoint 打不开：没有找到任何幻灯片',
  });

  const pageOk = input.pdfPages !== null && input.pdfPages === input.pptxSlides &&
    (input.requestedPages === null || Math.abs(input.pdfPages - input.requestedPages) <= 1) &&
    (input.maxPages == null || input.pdfPages <= input.maxPages);
  const pageDetail = input.pdfPages === null
    ? 'LibreOffice 没能把 PPTX 转成 PDF'
    : input.pdfPages !== input.pptxSlides
      ? `PPTX 内部 ${input.pptxSlides} 页，PDF 却是 ${input.pdfPages} 页`
      : input.maxPages != null
        ? `共 ${input.pdfPages} 页（上限 ${input.maxPages} 页）`
        : input.requestedPages === null
          ? `共 ${input.pdfPages} 页`
          : `共 ${input.pdfPages} 页（要求约 ${input.requestedPages} 页，允许 ±1）`;
  checks.push({ name: 'verify.slides.pages', ok: pageOk, detail: pageDetail });

  checks.push({
    name: 'verify.slides.blank',
    ok: input.blankPages.length === 0 && input.pdfPages !== null,
    detail: input.pdfPages === null
      ? '没有生成 PDF，无法检查空白页'
      : input.blankPages.length === 0
        ? '每一页都有内容，没有空白页'
        : `第 ${input.blankPages.slice(0, 8).join('、')} 页是空白页`,
  });

  const hasCjkFont = input.fonts.some((name) => /noto.*cjk|source han|wenquanyi|droid sans fallback/i.test(name));
  const fontOk = input.hasNotoInPptx && (!input.hasChineseText || hasCjkFont);
  checks.push({
    name: 'verify.slides.font',
    ok: fontOk,
    detail: fontOk
      ? '中文字体已设置为 Noto Sans CJK SC，PDF 中文字体正常'
      : input.hasNotoInPptx
        ? `PDF 没有嵌入中文字体（字体：${input.fonts.slice(0, 4).join('、') || '未知'}），中文可能显示成方框`
        : 'PPTX 里没有设置 Noto Sans CJK SC，中文可能显示成方框',
  });

  const ratioOk = input.ratio !== null && Math.abs(input.ratio - 16 / 9) <= 0.02;
  checks.push({
    name: 'verify.slides.aspect',
    ok: ratioOk,
    detail: ratioOk
      ? '版式是 16:9'
      : input.ratio === null ? '读不到幻灯片尺寸' : `版式不是 16:9（宽高比 ${input.ratio.toFixed(3)}）`,
  });

  checks.push({
    name: 'verify.slides.pdf',
    ok: input.pdfReady,
    detail: input.pdfReady ? '已生成可下载的 PDF' : 'PDF 没有生成，用户无法下载 PDF',
  });

  checks.push({
    name: 'verify.slides.preview',
    ok: input.previewReady,
    detail: input.previewReady ? '已生成首页预览图' : '没有生成首页预览图',
  });

  return checks;
}

async function run(
  sandbox: Sandbox,
  command: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const res = await sandbox.exec(command, { cwd: '/workspace', timeoutMs, env });
  return { exitCode: res.exitCode, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

/** 主入口：任何工具异常都转成一条失败 check（不要冒到 lifecycle 的 infra 分支）。 */
export async function runSlidesVerify(opts: SlidesVerifyOptions): Promise<BrowserVerifyReport> {
  const dir = opts.artifactDir ?? '/workspace/dist';
  const started = Date.now();
  const checks: VerifyCheck[] = [];
  const progress = (check: VerifyCheck, at: number): void => {
    opts.onProgress?.({ name: check.name, summary: check.detail ?? '', ok: check.ok, durationMs: Date.now() - at });
  };

  let abs: string;
  try {
    abs = resolveSlidesPath(dir, opts.file);
  } catch (error) {
    const check: VerifyCheck = {
      name: 'verify.slides.open',
      ok: false,
      detail: `PPTX 文件名不合法：${(error as Error).message.slice(0, 120)}`,
    };
    checks.push(check);
    progress(check, started);
    return { ok: false, checks, viewports: [], summary: `验收没通过：${check.detail}` };
  }

  const base = abs.split('/').at(-1) ?? '';
  const stem = base.replace(/\.pptx$/i, '');
  const pdfName = `${stem}.pdf`;
  const out = `/tmp/fcloud-pptx-${randomUUID()}`;
  const env = { FCLOUD_DOC: abs, FCLOUD_OUT: out, FCLOUD_PDF: `${out}/${pdfName}`, FCLOUD_DIST: dir, FCLOUD_PDF_NAME: pdfName };
  const timeoutMs = opts.timeoutMs ?? 240_000;

  try {
    const openStarted = Date.now();
    await run(opts.sandbox, 'mkdir -p "$FCLOUD_OUT"', env, 10_000);
    // 工具缺失是镜像/部署问题，不是用户文件问题：交给 lifecycle 的 infra 分支（不判 failed、不喂回 agent）。
    const tools = await run(opts.sandbox, 'command -v soffice pdftoppm pdfinfo pdffonts pdftotext >/dev/null 2>&1', env, 10_000);
    if (tools.exitCode !== 0) {
      return infraFailureReport('验收镜像缺少 LibreOffice Impress / poppler 工具');
    }
    const zip = await run(opts.sandbox, 'unzip -t "$FCLOUD_DOC" >/dev/null 2>&1', env, 60_000);
    const pres = await run(opts.sandbox, 'unzip -p "$FCLOUD_DOC" ppt/presentation.xml', env, 60_000);
    const presentationXml = pres.exitCode === 0 ? pres.stdout : '';
    const slideXml = await run(opts.sandbox, 'unzip -p "$FCLOUD_DOC" ppt/slides/slide1.xml', env, 60_000);
    const themeXml = await run(opts.sandbox, 'unzip -p "$FCLOUD_DOC" ppt/theme/theme1.xml', env, 60_000);
    const pptxSlides = parseSlideCount(presentationXml);
    const ratio = parseSlideRatio(presentationXml);
    const hasNotoInPptx = /typeface="Noto Sans CJK SC"/i.test(`${slideXml.stdout}\n${themeXml.stdout}`);
    const openCheck: VerifyCheck = {
      name: 'verify.slides.open',
      ok: zip.exitCode === 0 && pptxSlides > 0,
      detail: zip.exitCode !== 0 || pptxSlides === 0
        ? 'PowerPoint 打不开：不是合法的 .pptx 或没有任何幻灯片'
        : `PowerPoint 可以正常打开（${pptxSlides} 页）`,
    };
    // 先只记一条 open；页数/字体等在拿到 PDF 后统一汇总（checksForSlides 会重复 open，这里去掉重复）。
    checks.push(openCheck);
    progress(openCheck, openStarted);
    if (!openCheck.ok) {
      markers(checks, opts, pptxSlides, null, null, [], [], hasNotoInPptx, ratio, false, false);
      const { ok, summary } = summarize(checks);
      return { ok, checks, viewports: [], summary };
    }

    // Impress 全页转 PDF。soffice 失败时也可能返回 0，必须检查 PDF 是否真的存在。
    const conv = await run(
      opts.sandbox,
      'soffice --headless --norestore --nolockcheck -env:UserInstallation="file://$FCLOUD_OUT/profile" --convert-to pdf:impress_pdf_Export --outdir "$FCLOUD_OUT" "$FCLOUD_DOC"',
      env,
      timeoutMs,
    );
    const pdfCheck = await run(opts.sandbox, 'test -s "$FCLOUD_PDF"', env, 10_000);
    const pdfReady = conv.exitCode === 0 && pdfCheck.exitCode === 0;
    const pdfInfo = pdfReady ? await run(opts.sandbox, 'LC_ALL=C pdfinfo "$FCLOUD_PDF"', env, 30_000) : null;
    const pdfPages = pdfInfo && pdfInfo.exitCode === 0 ? parsePdfPages(pdfInfo.stdout) : null;

    const pdfText = pdfReady
      ? await run(opts.sandbox, 'pdftotext -layout "$FCLOUD_PDF" -', env, 60_000)
      : null;
    const pageTexts = (pdfText?.stdout ?? '').split('\f');
    const hasChineseText = /[\u4e00-\u9fff]/.test(pageTexts.join(''));

    const fontsRes = pdfReady ? await run(opts.sandbox, 'LC_ALL=C pdffonts "$FCLOUD_PDF"', env, 30_000) : null;
    const fonts = fontsRes && fontsRes.exitCode === 0 ? parsePdfFonts(fontsRes.stdout) : [];

    // 每页渲染一张低分辨率灰度图判断空白（标题页有标题，不会误判）。
    const blankPages: number[] = [];
    if (pdfReady && pdfPages !== null) {
      const render = await run(
        opts.sandbox,
        'i=1; while [ "$i" -le "$FCLOUD_PAGES" ]; do pdftoppm -gray -r 20 -f "$i" -l "$i" -singlefile "$FCLOUD_PDF" "$FCLOUD_OUT/page-$i"; i=$((i+1)); done',
        { ...env, FCLOUD_PAGES: String(pdfPages) },
        timeoutMs,
      );
      if (render.exitCode !== 0) {
        blankPages.push(...Array.from({ length: pdfPages }, (_, i) => i + 1));
      } else {
        for (let page = 1; page <= pdfPages; page += 1) {
          try {
            const bytes = await opts.sandbox.readFile(`${out}/page-${page}.pgm`);
            const pgm = parsePgm(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
            if (!pgm || isBlankPgm(pgm)) blankPages.push(page);
          } catch {
            blankPages.push(page);
          }
        }
      }
    }

    const copy = pdfReady ? await run(opts.sandbox, 'cp "$FCLOUD_PDF" "$FCLOUD_DIST/$FCLOUD_PDF_NAME"', env, 30_000) : null;
    const pdfCopied = copy?.exitCode === 0;

    // 首页预览图（1200px 宽，比例按页面）。
    let previewReady = false;
    let preview: Uint8Array | null = null;
    let previewW = 0;
    let previewH = 0;
    if (pdfReady) {
      const previewRes = await run(
        opts.sandbox,
        'pdftoppm -png -scale-to-x 1200 -scale-to-y -1 -f 1 -l 1 -singlefile "$FCLOUD_PDF" "$FCLOUD_OUT/preview"',
        env,
        timeoutMs,
      );
      if (previewRes.exitCode === 0) {
        try {
          const bytes = await opts.sandbox.readFile(`${out}/preview.png`);
          const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          if (png.length > 45 && png.subarray(0, 8).equals(PNG_SIGNATURE) && png.toString('ascii', 12, 16) === 'IHDR') {
            const width = png.readUInt32BE(16);
            const height = png.readUInt32BE(20);
            if (width > 0 && height > 0 && width <= 1200 && height <= 2401) {
              previewReady = true;
              preview = bytes;
              previewW = width;
              previewH = height;
            }
          }
        } catch {
          /* previewReady=false */
        }
      }
    }

    // 去掉重复的 open，用 checksForSlides 生成完整集合。
    const requirement = parsePageRequirement(opts.prompt);
    const details = checksForSlides({
      pptxSlides,
      pdfPages,
      requestedPages: requirement.target,
      maxPages: requirement.max,
      blankPages,
      fonts,
      hasChineseText,
      hasNotoInPptx,
      ratio,
      pdfReady: pdfCopied,
      previewReady,
    });
    checks.length = 0;
    checks.push(...details);
    for (const check of details) progress(check, Date.now());

    const { ok, summary } = summarize(checks);
    const viewports = preview && previewReady
      ? [{
          name: 'desktop' as const,
          width: previewW,
          height: previewH,
          consoleErrors: [],
          failedRequests: [],
          overflowPx: 0,
          screenshot: preview,
        }]
      : [];
    return { ok, checks, viewports, summary };
  } catch (error) {
    // 工具异常（sandbox 挂了等）交给 lifecycle 的 infra 分支：不是文件本身的问题。
    throw error;
  } finally {
    try {
      await run(opts.sandbox, 'rm -rf -- "$FCLOUD_OUT"', env, 10_000);
    } catch {
      // 沙箱销毁时会清理。
    }
  }
}

/** 早期返回时补上剩余 check（避免只有 open 一条，前端/日志信息不足）。 */
function markers(
  checks: VerifyCheck[],
  _opts: SlidesVerifyOptions,
  pptxSlides: number,
  pdfPages: number | null,
  requestedPages: number | null,
  blankPages: number[],
  fonts: string[],
  hasNotoInPptx: boolean,
  ratio: number | null,
  pdfReady: boolean,
  previewReady: boolean,
): void {
  const extra = checksForSlides({
    pptxSlides,
    pdfPages,
    requestedPages,
    blankPages,
    fonts,
    hasChineseText: false,
    hasNotoInPptx,
    ratio,
    pdfReady,
    previewReady,
  }).filter((check) => check.name !== 'verify.slides.open');
  checks.push(...extra);
}
