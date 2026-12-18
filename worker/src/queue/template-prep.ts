// 3.11.0：照模板做 —— 让 agent 真正「看到」用户上传的 Word / PPT / Excel / PDF 模板。
//
// 以前只给 agent 原文件和「怎么抽文字」的说明：格式（字体字号、页边距、表格、版式）全丢，
// 也没有看图工具，只能凭文字猜样子，再用 docx / pptxgenjs 从零生成 → 格式和模板对不上。
//
// 现在放好上传文件后，在沙箱里跑 /opt/office/template.mjs prepare：
//   1. 每个模板渲染成页面图（<文件>.pages/page-N.png，最多 6 页）→ 开放 view_image，agent 能看原样；
//   2. 写一份格式说明（<文件>.format.md）：页面设置、字体字号、样式、逐段 / 逐页结构、表格单元格；
//   3. 提示词要求在**原文件上原地修改**（template.mjs edit），样式表 / 页眉页脚 / 母版全保留。
// 验收时再用 template.mjs compare 把成品和模板对一遍格式（runTemplateCheck）。
//
// 全部是增强项：镜像里没有工具 / 渲染失败 → 只记日志，任务照常跑。
import type { Sandbox } from '@fcloud/shared';
import type { VerifyCheck } from '../verify/report.js';
import type { StagedUpload } from './stage-uploads.js';
import { matchTemplateByName } from './deliverables.js';

export const OFFICE_TOOL = '/opt/office/template.mjs';
/** 最多给几个上传文件做模板准备（每个 3–10 秒）。 */
export const TEMPLATE_PREP_MAX_FILES = 4;
/** 每个模板最多渲染几页。 */
export const TEMPLATE_PREP_MAX_PAGES = 6;
export const TEMPLATE_CHECK_NAME = 'verify.template';
/** template.mjs edit 写下的标记：哪个模板生成了哪个成品。 */
export const TEMPLATE_MARKER = '/workspace/.fcloud/template-used.json';

export type TemplateKind = 'docx' | 'pptx' | 'xlsx' | 'pdf' | 'legacy';

export interface TemplatePrep {
  /** 上传文件在沙箱里的相对路径（相对 /workspace）。 */
  path: string;
  kind: TemplateKind;
  /** 页面图（相对 /workspace），可直接给 view_image。 */
  pages: string[];
  /** 原文件总页数（可能比渲染出来的多）。 */
  totalPages: number;
  /** 格式说明（相对 /workspace）；没生成时为 null。 */
  formatPath: string | null;
}

export function templateKind(name: string): TemplateKind | null {
  const ext = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  if (ext === 'docx' || ext === 'docm' || ext === 'dotx') return 'docx';
  if (ext === 'pptx' || ext === 'pptm' || ext === 'potx') return 'pptx';
  if (ext === 'xlsx' || ext === 'xlsm' || ext === 'xltx') return 'xlsx';
  if (ext === 'pdf') return 'pdf';
  if (['doc', 'ppt', 'xls', 'odt', 'odp', 'ods', 'rtf'].includes(ext)) return 'legacy';
  return null;
}

const WS = '/workspace/';
const rel = (abs: string): string => (abs.startsWith(WS) ? abs.slice(WS.length) : abs);

/** 对 Office / PDF 上传文件生成页面图和格式说明。失败只告警。 */
export async function prepareTemplates(opts: {
  sandbox: Pick<Sandbox, 'exec'>;
  staged: StagedUpload[];
  warn: (message: string) => void;
}): Promise<TemplatePrep[]> {
  const out: TemplatePrep[] = [];
  const candidates = opts.staged
    .map((f) => ({ f, kind: templateKind(f.name) }))
    .filter((x): x is { f: StagedUpload; kind: TemplateKind } => x.kind !== null)
    .slice(0, TEMPLATE_PREP_MAX_FILES);
  for (const { f, kind } of candidates) {
    try {
      // 路径走环境变量，命令本身是常量（文件名是用户给的，不能拼进命令）
      const res = await opts.sandbox.exec(`node ${OFFICE_TOOL} prepare "$FCLOUD_FILE" ${TEMPLATE_PREP_MAX_PAGES}`, {
        timeoutMs: 180_000,
        env: { FCLOUD_FILE: WS + f.path },
      });
      if (res.exitCode !== 0) {
        opts.warn(`模板准备失败 ${f.name}（exit ${res.exitCode}）：${(res.stderr || res.stdout).slice(0, 200)}`);
        continue;
      }
      const line = res.stdout.trim().split('\n').at(-1) ?? '';
      const raw = JSON.parse(line) as { pages?: unknown; total?: unknown; format?: unknown; renderError?: unknown };
      const pages = Array.isArray(raw.pages) ? raw.pages.filter((p): p is string => typeof p === 'string').map(rel) : [];
      const formatPath = typeof raw.format === 'string' && raw.format ? rel(raw.format) : null;
      if (typeof raw.renderError === 'string') opts.warn(`模板 ${f.name} 页面图渲染失败：${raw.renderError}`);
      if (!pages.length && !formatPath) continue;
      out.push({ path: f.path, kind, pages, totalPages: typeof raw.total === 'number' ? raw.total : pages.length, formatPath });
    } catch (e) {
      opts.warn(`模板准备出错 ${f.name}：${(e as Error).message}`);
    }
  }
  return out;
}

const OUTPUT_KIND: Partial<Record<string, TemplateKind>> = { docx: 'docx', xlsx: 'xlsx', slides: 'pptx' };

/** 给 agent 的说明：模板在哪、怎么看、怎么在原文件上改、怎么自检。 */
export function templatePromptSection(preps: TemplatePrep[], taskType: string): string {
  if (!preps.length) return '';
  const lines: string[] = ['', '## 上传文件的原样（页面图）和格式'];
  lines.push('下面每个文件都已经渲染成页面图、整理好格式说明。用户让你「照这个模板 / 格式 / 样式做」，或者文件本身就是待填写的表格 / 报告模板时，必须照它做：');
  for (const p of preps) {
    const pageNote = p.pages.length
      ? `页面图 ${p.pages[0]}${p.pages.length > 1 ? ` … ${p.pages.at(-1)}` : ''}（共 ${p.totalPages} 页${p.totalPages > p.pages.length ? `，渲染了前 ${p.pages.length} 页` : ''}）`
      : '页面图渲染失败';
    lines.push(`- ${p.path}：${pageNote}${p.formatPath ? `；格式说明 ${p.formatPath}` : ''}`);
  }
  lines.push(
    '',
    '照模板做的步骤：',
    '1. 先 `view_image` 看模板第 1 页（版式、表格、标题位置一眼就清楚），再 `read_file` 读格式说明（精确的字体、字号、页边距、每段 / 每页编号）。',
    '   看图次数有限：模板看 1–2 页，留 1–2 次给自己的成品。',
  );
  const out = OUTPUT_KIND[taskType];
  const same = out ? preps.find((p) => p.kind === out) : undefined;
  if (same) {
    lines.push(
      `2. **在模板原文件上改，不要从零生成**（这一条优先于前面「用 docx 库 / pptxgenjs / build.mjs 生成」的要求）：`,
      `   \`node ${OFFICE_TOOL} outline ${same.path}\` 看编号 → 写 ops.json → \`node ${OFFICE_TOOL} edit ${same.path} ops.json /workspace/dist/<文件名>\`。`,
      '   ops 的写法、段落格式参数（对齐、首行缩进、行距、字体字号）都在格式说明末尾，**不要读 template.mjs 源码，也不要自己写脚本改 XML**。',
      // 3.24：线上实验报告的数据表和插图是 agent 自己写脚本拼的 XML，列宽单位算错，整张表只有 1.2 cm 宽
      // 3.24.2：沙箱装了 python3 + matplotlib / pandas，模板任务的图表用真数据算出来再画（不再照抄范例）
      '   要加数据表格就用 `table`（模板里没有可照抄的数据表时**不写 like**，自动占满正文宽）；要插图就用 `image`（png / jpg / svg）。',
      '   要加数据图表（柱状 / 折线 / 饼 / 散点 / 误差曲线）就用 python3 + matplotlib 画成 PNG',
      '   （`python3 analysis.py` → `charts/*.png`，dpi 200），再用 `image` 操作插进文档；',
      '   流程图 / 框图仍用 SVG。表格里的数据、统计结果、图的数值必须来自这次真实运行，不要照抄范例。',
      '   格式说明里「需要填写的位置」列出了表格里每个要填的空格和现成的 setCell 写法：**先把它们全部填上**（用户给了的信息一定要填进去）。',
      '   xlsx 用 exceljs 读模板、填值、另存（同样在格式说明末尾）。这样样式表、页眉页脚、编号、母版、主题配色、列宽都原样保留，你只负责内容。',
      // 3.15.1：线上反馈——实验报告模板首页是表头表格 + 一行说明，后面是给手写留的空段和一个分页符。
      // agent 把正文写在分页符后面，首页下半页整片空白，还在第 2 页开头把课程名、实验者、学号抄了一行。
      '   Word 正文**紧接着模板的说明段往下写**（像人在空白处打字一样）：模板里留给手写的空段和分页符（outline 里标了 [分页符…]）',
      '   用 `{"op":"delete","from":i,"to":j}` 删掉写不满的部分，**保留**末尾的签字 / 日期行（如「指导教师」「年 月 日」）；不要自己再插分页。',
      '   表格里已经填好的信息（课程名、实验者、班级学号、时间地点等）**不要在正文里再抄一遍**当页眉或抬头。',
      `3. 自检：\`node ${OFFICE_TOOL} render /workspace/dist/<文件名> /tmp/out\` 出页面图，\`view_image /tmp/out/page-1.png\` 和模板对照；`,
      `   \`node ${OFFICE_TOOL} compare ${same.path} /workspace/dist/<文件名>\` 会列出和模板不一致的格式、没填的空格。验收也会跑这个对比，没填的空格会退回重做。`,
      '   总结里只写你真的做了的事（比如没填的格子不要说填了）。',
      // 3.24.1：线上一个 Word 模板任务跑满时限、最后只交了方案没写出文件：agent 一直在手写表格 XML，
      // 没用 3.24 已有的 table / image 操作；用户说「继续」后它又把旧脚本接着改。
      '4. **用掉一半时间预算之前，必须先在 `dist/` 产出一个能打开的版本**（在这个模板上 edit 出来的成品），再迭代改进：',
      '   先按 outline 的编号把该填的填上、该插的表格 / 插图插上，生成一版交差，之后每轮在这个成品上改。',
      '   **续做时如果上一轮的脚本是手写 XML，就弃用它**，改用 template.mjs 的操作（`setText` / `insertAfter` / `table` / `image` / `setCell`）重做。',
    );
    const sameAll = preps.filter((p) => p.kind === out);
    if (sameAll.length > 1) {
      lines.push(
        `   这次有 ${sameAll.length} 个同类型模板（${sameAll.map((p) => p.path.split('/').at(-1)).join('、')}）：每份成品都在**对应的**模板上 edit，`,
        '   成品文件名保留模板名里的关键词（例如模板「预习报告.docx」→ 成品「实验一_预习报告.docx」）；要交付多份文件时每份单独生成，验收会逐个和对应模板对比。',
      );
    }
  } else {
    lines.push(
      '2. 做成品时照着页面图里的版式（标题层级、字体风格、配色、表格结构、页面方向）来做；需要转格式时先 `soffice --headless --convert-to docx|pptx|xlsx` 再在转出来的文件上改。',
    );
  }
  lines.push('用户只是把文件当资料（不是模板）时，按资料读就行，不用照它的格式。');
  return lines.join('\n');
}

/** 有可看的页面图就开放 view_image。 */
export function hasTemplatePages(preps: TemplatePrep[]): boolean {
  return preps.some((p) => p.pages.length > 0);
}

const TEMPLATE_WORDS = /模板|模版|格式|样式|版式|照着|按照|参照|仿照|一样|填写|填好|填上|template|format|layout|style/i;

/**
 * 选哪个上传文件当模板来对比：
 *   1. agent 用 template.mjs edit 生成过 → 用标记里的模板；
 *   2. 否则：同类型上传文件恰好一个，且用户要求里提到「模板 / 格式 / 照着」之类 → 用它
 *      （agent 没在模板上改、从零生成了，正是最需要对比的情况）。
 */
export async function pickTemplateForCheck(opts: {
  sandbox: Pick<Sandbox, 'readFile'>;
  preps: TemplatePrep[];
  taskType: string;
  prompt: string;
  output: string;
}): Promise<string | null> {
  const want = OUTPUT_KIND[opts.taskType];
  if (!want) return null;
  try {
    const raw = JSON.parse(new TextDecoder().decode(await opts.sandbox.readFile(TEMPLATE_MARKER))) as { template?: unknown; output?: unknown };
    if (typeof raw.template === 'string' && templateKind(raw.template) === want) return raw.template;
  } catch {
    // 没有标记：走启发式
  }
  const same = opts.preps.filter((p) => p.kind === want);
  if (same.length === 1 && TEMPLATE_WORDS.test(opts.prompt)) return WS + same[0]!.path;
  return null;
}

async function readMarker(sandbox: Pick<Sandbox, 'readFile'>, want: TemplateKind): Promise<{ template: string; output: string | null } | null> {
  try {
    const raw = JSON.parse(new TextDecoder().decode(await sandbox.readFile(TEMPLATE_MARKER))) as { template?: unknown; output?: unknown };
    if (typeof raw.template === 'string' && templateKind(raw.template) === want) {
      return { template: raw.template, output: typeof raw.output === 'string' ? raw.output : null };
    }
  } catch {
    // 没有标记
  }
  return null;
}

/**
 * 3.13 多文件：给每个成品挑模板。
 *   - 只有一个成品：与 pickTemplateForCheck 完全一致；
 *   - 多个成品：标记里记的那个成品 → 标记的模板；其余按文件名配对（预习报告 ↔ 预习报告模板），
 *     配不上时同类型模板唯一就用它，否则退回标记的模板；
 *   - 既没有标记、提示词也没提模板 / 格式 → 都不对比（用户只是给资料）。
 */
export async function pickTemplatesForOutputs(opts: {
  sandbox: Pick<Sandbox, 'readFile'>;
  preps: TemplatePrep[];
  taskType: string;
  prompt: string;
  outputs: string[];
}): Promise<Array<{ output: string; template: string }>> {
  if (opts.outputs.length <= 1) {
    const out: Array<{ output: string; template: string }> = [];
    for (const output of opts.outputs) {
      const template = await pickTemplateForCheck({ ...opts, output });
      if (template) out.push({ output, template });
    }
    return out;
  }
  const want = OUTPUT_KIND[opts.taskType];
  if (!want) return [];
  const marker = await readMarker(opts.sandbox, want);
  const same = opts.preps.filter((p) => p.kind === want).map((p) => WS + p.path);
  if (!marker && !(same.length && TEMPLATE_WORDS.test(opts.prompt))) return [];
  const pool = marker && !same.includes(marker.template) ? [...same, marker.template] : same;
  return opts.outputs.flatMap((output) => {
    const template = (marker && marker.output === output ? marker.template : null)
      ?? matchTemplateByName(output, pool)
      ?? (same.length === 1 ? same[0]! : null)
      ?? marker?.template
      ?? null;
    return template ? [{ output, template }] : [];
  });
}

/** 跑一次 template.mjs compare。返回 null = 工具出错（不影响验收）。 */
async function compareWithTemplate(
  sandbox: Pick<Sandbox, 'exec'>,
  template: string,
  output: string,
  label = '',
): Promise<VerifyCheck | null> {
  try {
    const res = await sandbox.exec(`node ${OFFICE_TOOL} compare "$FCLOUD_TPL" "$FCLOUD_OUT"`, {
      timeoutMs: 60_000,
      env: { FCLOUD_TPL: template, FCLOUD_OUT: output },
    });
    if (res.exitCode !== 0) return null;
    const raw = JSON.parse(res.stdout.trim().split('\n').at(-1) ?? '') as { issues?: Array<{ level?: string; msg?: string }> };
    const issues = Array.isArray(raw.issues) ? raw.issues : [];
    const blocking = issues.filter((i) => i.level === 'blocking').map((i) => String(i.msg ?? ''));
    const minor = issues.filter((i) => i.level !== 'blocking').map((i) => String(i.msg ?? ''));
    const name = rel(template).split('/').at(-1);
    if (blocking.length) {
      return {
        name: TEMPLATE_CHECK_NAME,
        ok: false,
        detail: `${label}和模板 ${name} 的格式不一致：${blocking.join('；')}。请在模板原文件上用 template.mjs edit 修改，不要从零生成`.slice(0, 400),
      };
    }
    return { name: TEMPLATE_CHECK_NAME, ok: true, detail: minor.length ? `${label}格式和模板 ${name} 一致（小差异：${minor.join('；')}）`.slice(0, 300) : `${label}格式和模板 ${name} 一致` };
  } catch {
    return null;
  }
}

/** FinalCheck 的模板格式对比。返回 null = 不适用 / 工具出错（不影响验收）。 */
export async function runTemplateCheck(opts: {
  sandbox: Pick<Sandbox, 'exec' | 'readFile'>;
  preps: TemplatePrep[];
  taskType: string;
  prompt: string;
  /** 成品绝对路径。 */
  output: string;
}): Promise<VerifyCheck | null> {
  const template = await pickTemplateForCheck(opts);
  if (!template) return null;
  return compareWithTemplate(opts.sandbox, template, opts.output);
}

/**
 * 3.13：每个成品都和它对应的模板对比（以前只比第一个成品）。
 * 多个成品时 detail 前注明是哪个文件。工具出错的那个跳过。
 */
export async function runTemplateChecks(opts: {
  sandbox: Pick<Sandbox, 'exec' | 'readFile'>;
  preps: TemplatePrep[];
  taskType: string;
  prompt: string;
  /** 成品绝对路径（调用方已按上限截断）。 */
  outputs: string[];
}): Promise<VerifyCheck[]> {
  const pairs = await pickTemplatesForOutputs(opts);
  const multi = opts.outputs.length > 1;
  const checks: VerifyCheck[] = [];
  for (const { output, template } of pairs) {
    const check = await compareWithTemplate(opts.sandbox, template, output, multi ? `${output.split('/').at(-1)}：` : '');
    if (check) checks.push(check);
  }
  return checks;
}
