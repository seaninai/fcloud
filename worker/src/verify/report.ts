// 验收结果的类型与「人话」转换（issue #40）。
//
// 设计原则：
//   - 机器读结构（checks 数组），人读 detail；detail 必须是一句能听懂的话，
//     不能是原始 stderr / tar 英文原文。
//   - 这里不碰网络和浏览器，纯逻辑，单测覆盖。
import { LLM_FATAL_TEXT, llmFatalReason } from '../llm/errors.js';

/** 单项验收结果。name 用 verify.* 命名（进度事件里同名）。 */
export interface VerifyCheck {
  name: string;
  ok: boolean;
  /** 失败时给人看的一句话（≤ 120 字）；通过时可为摘要。 */
  detail?: string;
}

export interface ConsoleError {
  text: string;
  url?: string;
}

export interface FailedRequest {
  url: string;
  status?: number;
  reason?: string;
}

/** 一个视口（桌面 / 手机）的验收数据。 */
export interface ViewportReport {
  name: 'desktop' | 'mobile';
  width: number;
  height: number;
  consoleErrors: ConsoleError[];
  failedRequests: FailedRequest[];
  /** 横向溢出像素数（scrollWidth - clientWidth），<=0 表示没溢出。 */
  overflowPx: number;
  screenshot?: Uint8Array;
  /** 3.15.0：文档类产物整份导出的 PDF（预览面板用浏览器自带的 PDF 查看器翻页看全部内容）。 */
  pdf?: Uint8Array;
}

export interface LinkReport {
  checked: number;
  broken: Array<{ url: string; status?: number; reason?: string }>;
}

export interface MediaReport {
  ok: boolean;
  durationSeconds?: number;
  detail?: string;
}

export interface BrowserVerifyReport {
  ok: boolean;
  checks: VerifyCheck[];
  viewports: ViewportReport[];
  links?: LinkReport;
  media?: MediaReport;
  /**
   * 验收**工具本身**出错（浏览器起不来 / ffprobe 挂了），不是页面有问题（issue #40 审查意见）。
   * 这种情况：不重试整条任务（会把 agent 白跑一遍）、不喂回 agent 修（它修不了浏览器），
   * 任务照常 done，只在 checks 里留一条 verify.infra 告诉用户「这次没能自动验收」。
   */
  infra?: boolean;
  /** 给用户的总结（一句话）。 */
  summary: string;
}

/**
 * 把单视口的原始数据转成几条 checks。
 * 文案在这里统一生成，保证「人话」——例如
 *   「手机宽度下页面横向溢出 120px」
 *   而不是「scrollWidth 510 > clientWidth 390」
 */
export function checksForViewport(v: ViewportReport): VerifyCheck[] {
  const label = v.name === 'mobile' ? `手机宽度（${v.width}px）` : `桌面宽度（${v.width}px）`;
  const prefix = v.name === 'mobile' ? 'verify.mobile' : 'verify.desktop';

  return [
    {
      name: `${prefix}.open`,
      ok: true, // 能走到这里说明页面加载成功了（加载失败会在 browser 层抛错）
      detail: `${label}页面打开正常`,
    },
    {
      name: `${prefix}.console`,
      ok: v.consoleErrors.length === 0,
      detail:
        v.consoleErrors.length === 0
          ? '控制台没有报错'
          : `控制台有 ${v.consoleErrors.length} 条报错：${truncate(v.consoleErrors[0]!.text, 90)}`,
    },
    {
      name: `${prefix}.network`,
      ok: v.failedRequests.length === 0,
      detail:
        v.failedRequests.length === 0
          ? '所有资源都加载成功'
          : `${v.failedRequests.length} 个资源加载失败，例如 ${describeFailedRequest(v.failedRequests[0]!)}`,
    },
    {
      name: `${prefix}.overflow`,
      ok: v.overflowPx <= 0,
      detail:
        v.overflowPx <= 0
          ? '没有横向溢出'
          : `${label}下页面横向溢出 ${Math.round(v.overflowPx)}px（用户要左右拖动才能看全）`,
    },
  ];
}

/** 断链。 */
export function checksForLinks(links: LinkReport | undefined): VerifyCheck[] {
  if (!links) return [];
  return [
    {
      name: 'verify.links',
      ok: links.broken.length === 0,
      detail:
        links.broken.length === 0
          ? `检查了 ${links.checked} 个站内链接，都能打开`
          : `${links.broken.length} 个站内链接打不开，例如 ${describeFailedRequest(links.broken[0]!)}`,
    },
  ];
}

/** 视频用 ffprobe 的结果。 */
export function checksForMedia(media: MediaReport): VerifyCheck[] {
  return [
    {
      name: 'verify.video',
      ok: media.ok,
      detail: media.ok
        ? `视频可以正常播放（${media.durationSeconds ? `${media.durationSeconds.toFixed(1)} 秒` : '时长正常'}）`
        : media.detail ?? '视频文件无法解码',
    },
  ];
}

/** 一个资源的失败说明（人话）。 */
export function describeFailedRequest(r: { url: string; status?: number; reason?: string }): string {
  const path = shortPath(r.url);
  if (r.status === 404) return `${path} 不存在（404）`;
  if (r.status === 403) return `${path} 没有访问权限（403）`;
  if (typeof r.status === 'number' && r.status >= 500) return `${path} 服务端出错（${r.status}）`;
  if (r.reason) return `${path} 加载失败（${r.reason}）`;
  if (typeof r.status === 'number') return `${path} 返回 ${r.status}`;
  return `${path} 加载失败`;
}

/** 只留路径，去掉长域名，避免报告里塞满噪声。 */
export function shortPath(url: string): string {
  try {
    const u = new URL(url);
    const p = u.pathname + (u.search || '');
    return p.length > 60 ? `${p.slice(0, 57)}…` : p;
  } catch {
    return url.length > 60 ? `${url.slice(0, 57)}…` : url;
  }
}

/**
 * 把一次验收的失败原因压成 task_ops.detail 的内容（VARCHAR(200)，自动压行 + 截断）。
 *
 * 为什么要它：`task_ops` 原来只给 exec_heavy 写 detail，verify_* 的 detail 恒为 NULL，
 * 线上只能看到「verify_browser ok=0」却不知道是浏览器起不来还是页面不合格
 * （2026-12-05 那 5 条 ok=0 就是这么查不出原因的）。
 *
 * 两种口径：
 *   - 工具抛错 → 异常文本（浏览器起不来 / 脚本 exit 1）；
 *   - 跑完但不合格 → 第一条 failed check 的 name（如 `verify.mobile.overflow`），
 *     页面问题可能有好几条，只留第一条最重要的（checks 的顺序本身就是优先级）。
 * 通过时返回 null，不往 detail 里塞无用信息。
 */
export function verifyFailureDetail(result: unknown, error: unknown): string | null {
  // 工具抛错优先：这时根本没跑出报告
  if (error !== null && error !== undefined) {
    return error instanceof Error ? error.message : String(error);
  }
  const report = result as Partial<BrowserVerifyReport> | null | undefined;
  if (!report || typeof report !== 'object') return null;
  if (report.ok === true) return null;
  const firstFailed = report.checks?.find((c) => !c.ok);
  if (firstFailed) return firstFailed.name;
  // 没 checks 但不是 ok（理论不该出现）：退化成 summary
  return report.summary ?? null;
}

/** 验收工具本身出错时的报告（issue #40 审查意见）。 */
export function infraFailureReport(reason: string): BrowserVerifyReport {
  const detail = `这次没能完成自动验收（${reason}）`;
  return {
    ok: true, // 任务本身照常 done：我们只是没验成，不代表页面有问题
    infra: true,
    checks: [{ name: 'verify.infra', ok: false, detail }],
    viewports: [],
    summary: detail,
  };
}

// ───────────────────────── 失败项优先级 ─────────────────────────

/**
 * 失败项的严重程度顺序（下标越小越严重）。
 *
 * summarize 挑「最严重那条」和 buildFixPrompt 的排序**共用这一份**：以前两处各写一份数组，
 * 改一处漏一处就会出现「总结说溢出最严重、喂回却先列 console」的不一致。
 * 新增 check 时加在这里；不认识的 check 排在最后（彼此保持原有顺序）。
 */
export const VERIFY_CHECK_PRIORITY = [
  'overflow',
  'network',
  'links',
  'video',
  'blank',
  'font',
  'pages',
  'pdf',
  'aspect',
  'preview',
  'console',
  'open',
  'visual',
] as const;

/** 检查项名的优先级下标；不认识的名字排在最后。 */
export function checkPriority(name: string): number {
  const idx = VERIFY_CHECK_PRIORITY.findIndex((p) => name.endsWith(p));
  return idx < 0 ? VERIFY_CHECK_PRIORITY.length : idx;
}

/** 按严重程度排序（同优先级保持输入顺序，稳定）。 */
export function sortChecksByPriority<T extends { name: string }>(checks: T[]): T[] {
  return [...checks].sort((a, b) => checkPriority(a.name) - checkPriority(b.name));
}

// ───────────────────────── 结构化修复提示 ─────────────────────────

/** 修复提示的总字符预算（整条 prompt，含结尾「要求」）。超了先压细节，再把最低优先级的几项折叠成一行。 */
export const FIX_PROMPT_BUDGET = 2600;
/** 单条失败项最多占多少字符：保证**每条都能出现**，而不是前两条把预算吃光。 */
export const FIX_ITEM_BUDGET = 340;
/** 一条失败项至少要多少字符才值得占位（不够就直接计入「省略」）。 */
const MIN_ITEM_BUDGET = 120;
/** 同类报错最多保留几条不同的（其余折叠成一行）。 */
export const MAX_EVIDENCE_LINES = 3;
/** 给「…另有 N 项因长度限制省略」那一行预留的字符。 */
const OMIT_LINE_SLACK = 80;
const PHENOMENON_MAX = 140;
const EVIDENCE_MAX = 90;
const LOCATE_MAX = 100;
const ACTION_MAX = 150;

/** 一类报错去重后的结果。 */
export interface EvidenceLines {
  /** 保留的前几条（已压成一行并截断）。 */
  kept: string[];
  /** 折叠掉的条数（重复出现与超出上限的都算在内）。 */
  omitted: number;
}

/**
 * 同类报错去重：只保留前 limit 条**不同**的，其余折叠成「另省略 N 条同类报错」。
 *
 * 为什么必须去重：循环里 `console.error` 一次刷出几十条同样的报错时，
 * 原样拼进 prompt 会把它撑成几万字，模型读不完反而修不对。
 * 判重看压平后的全文（换行 / 连续空格不算区别），展示时再截断。
 */
export function dedupeEvidence(items: readonly string[], limit = MAX_EVIDENCE_LINES): EvidenceLines {
  const seen = new Set<string>();
  const kept: string[] = [];
  let omitted = 0;
  for (const raw of items) {
    const oneLine = truncate(String(raw ?? ''), 500);
    if (!oneLine) continue;
    if (seen.has(oneLine)) {
      omitted += 1;
      continue;
    }
    seen.add(oneLine);
    if (kept.length < limit) kept.push(truncate(oneLine, EVIDENCE_MAX));
    else omitted += 1;
  }
  return { kept, omitted };
}

/** 这条 check 属于哪个视口（verify.desktop.* / verify.mobile.*）。 */
function viewportFor(report: BrowserVerifyReport, name: string): ViewportReport | undefined {
  const vp = /^verify\.(desktop|mobile)\./.exec(name)?.[1];
  return vp ? report.viewports.find((v) => v.name === vp) : undefined;
}

/** 同类报错的原始清单（console / network / links）；其它 check 没有可去重的清单。 */
function evidenceFor(check: VerifyCheck, report: BrowserVerifyReport): EvidenceLines {
  const name = check.name;
  if (name.endsWith('console')) {
    const vp = viewportFor(report, name);
    const items = (vp?.consoleErrors ?? []).map((e) => (e.url ? `${e.text}（${shortPath(e.url)}）` : e.text));
    if (items.length) return dedupeEvidence(items);
  }
  if (name.endsWith('network')) {
    const vp = viewportFor(report, name);
    const items = (vp?.failedRequests ?? []).map((r) => describeFailedRequest(r));
    if (items.length) return dedupeEvidence(items);
  }
  if (name === 'verify.links' && report.links) {
    const items = report.links.broken.map((r) => describeFailedRequest(r));
    if (items.length) return dedupeEvidence(items);
  }
  return { kept: [], omitted: 0 };
}

/** 一条失败项：定位线索 + 明确的下一步动作。 */
interface FixAdvice {
  /** 定位线索（文件 / URL / 页码 / 元素）；没有就不输出这一行。 */
  locate?: string[];
  /** 下一步修复动作（告诉模型用哪个工具，而不是手改产物 / XML）。 */
  action: string;
}

/** slides 类失败项：一律引导回 `/opt/pptx/build.mjs`，不要手写 pptxgenjs 代码或 XML。 */
function slidesAdvice(name: string, detail: string): FixAdvice {
  const pages = /第 (\d+(?:、\d+)*) 页/.exec(detail)?.[1];
  if (name.endsWith('open')) {
    return { locate: ['/workspace/deck.json'], action: 'PPTX 打不开：改 /workspace/deck.json 后重新跑 node /opt/pptx/build.mjs 生成（不要手写 pptxgenjs 代码，也不要直接改 XML）。' };
  }
  if (name.endsWith('pages')) {
    return { locate: ['/workspace/deck.json 的 slides 数量'], action: '按用户要求的页数（允许 ±1）增减 deck.json 里的 slides 后重新跑 node /opt/pptx/build.mjs；改完直接收尾，不要反复数页数。' };
  }
  if (name.endsWith('blank')) {
    return {
      ...(pages ? { locate: [`/workspace/deck.json 里第 ${pages} 页对应的 slide`] } : { locate: ['/workspace/deck.json'] }),
      action: '给这些页补标题和要点（placeholder 里要有字），不要留空白页，也不要只剩一张没有文字的图。',
    };
  }
  if (name.endsWith('font')) {
    return { locate: ['/workspace/deck.json（不要自己指定字体名）'], action: '中文字体由 helper 固定为 Noto Sans CJK SC：去掉自己设的 fontFace，改完 deck.json 重跑 node /opt/pptx/build.mjs，PDF 里必须能看到中文字体。' };
  }
  if (name.endsWith('aspect')) {
    return { locate: ['node /opt/pptx/build.mjs 的默认版式'], action: '用 helper 默认的 16:9 版式，不要自己设页面尺寸，也不要加黑边把内容挤窄。' };
  }
  if (name.endsWith('pdf')) {
    return { locate: ['/workspace/dist/<标题>.pdf'], action: '重新跑 node /opt/pptx/build.mjs：helper 会同时产出 .pptx 和同名 .pdf，PDF 缺失时不要只交 pptx。' };
  }
  if (name.endsWith('preview')) {
    return { locate: ['/workspace/dist 下的首页预览图'], action: '重新跑 node /opt/pptx/build.mjs 生成首页预览 PNG（缺了用户看不到缩略图）。' };
  }
  return { locate: ['/workspace/deck.json'], action: '改 deck.json 后重新跑 node /opt/pptx/build.mjs，不要手改 XML。' };
}

/** docx / xlsx 类失败项：引导到沙箱预装的生成器，不要手写 OOXML。 */
function officeAdvice(name: string): FixAdvice {
  if (name.startsWith('verify.docx.')) {
    return { locate: ['/workspace/dist/<标题>.docx'], action: 'Word 文件用 node /opt/office/template.mjs edit 的 ops 改（有模板时按模板结构重新生成），不要手写 XML。' };
  }
  return { locate: ['/workspace/sheet.json'], action: 'Excel 文件改 sheet.json 后重新跑 node /opt/xlsx/build.mjs；公式错误值要在 spec 里改对，不要手写 OOXML。' };
}

/** 每种失败项的「定位 + 修复动作」。 */
function adviceFor(check: VerifyCheck, report: BrowserVerifyReport): FixAdvice {
  const name = check.name;
  const detail = check.detail ?? '';
  if (name.startsWith('verify.slides.')) return slidesAdvice(name, detail);
  if (name.startsWith('verify.docx.') || name.startsWith('verify.xlsx.')) return officeAdvice(name);

  const vp = viewportFor(report, name);
  const widthPx = /（(\d+)px）/.exec(detail)?.[1] ?? (vp ? String(vp.width) : null);
  const entry = widthPx ? `/workspace/dist/index.html（${widthPx}px 视口）` : '/workspace/dist/index.html';
  if (name.endsWith('overflow')) {
    const px = /溢出 (\d+)px/.exec(detail)?.[1];
    return {
      locate: [entry],
      action: `改 /workspace/dist 里把这个元素撑开的 CSS（固定 px 宽度 / min-width / 负 margin / 没设 box-sizing），换成 max-width:100%、百分比或 flex-wrap${px ? `；目标是至少收窄 ${px}px` : ''}，不要用 overflow-x:hidden 遮盖。`,
    };
  }
  if (name.endsWith('console')) {
    const firstUrl = vp?.consoleErrors.find((e) => e.url)?.url;
    return {
      locate: [firstUrl ? shortPath(firstUrl) : `${entry}里的脚本`],
      action: '按报错里的文件名和行号定位到那几行 JS 修掉；不要注释掉报错语句，也不要 try/catch 把错误静默吞掉。',
    };
  }
  if (name.endsWith('network')) {
    return { locate: ['/workspace/dist 下引用这些资源的页面'], action: '按上面的路径补齐缺失资源，或改成同目录相对路径（不要用 / 开头的绝对路径）；改完确认桌面和手机都没有加载失败的请求。' };
  }
  if (name === 'verify.links') {
    return { locate: ['/workspace/dist 下的页面与链接目标'], action: '把上面打不开的站内链接改成真实存在的同目录文件（相对路径），或删掉死链，不要留 href="#" 占位。' };
  }
  if (name === 'verify.video') {
    return { locate: ['/workspace/video 下的 Remotion 工程'], action: '用 render_video 重新渲染（模板在 /opt/remotion），确保输出 mp4 有 moov atom 且时长 ≥ 1 秒。' };
  }
  if (name.startsWith('verify.video.') && name.endsWith('blank')) {
    return { locate: ['/workspace/video 下的场景'], action: '视频开头 / 中间是黑屏：确认场景真的渲染出内容（没被 opacity:0 或空 div 盖住），改完用 render_video 重渲。' };
  }
  if (name.endsWith('static')) {
    return { locate: ['/workspace/video 下的场景与动画'], action: '整片几乎没有变化：给关键场景加动画 / 转场后再用 render_video 重渲。' };
  }
  if (name.endsWith('open')) {
    return { locate: ['/workspace/dist/index.html'], action: '产物入口不存在或打不开：确保 index.html 存在且是完整 HTML（不要只写片段），资源用相对路径。' };
  }
  if (name === 'verify.visual') {
    return {
      locate: ['/tmp/.fcloud-shots/desktop.png（桌面截图）', '/tmp/.fcloud-shots/mobile.png（手机截图）'],
      action: '先用 view_image 看这两张截图，再改截图里能看到的那几处（溢出 / 重叠 / 文字被截断 / 对比度太低），只修严重的，不要为了好看重写整页。',
    };
  }
  if (name === 'verify.template') {
    return { locate: ['/workspace/dist 下的成品 + 用户模板'], action: '按用户模板对齐纸张 / 页边距 / 默认字体 / 样式后重新生成，和模板保持一致。' };
  }
  return { locate: ['/workspace/dist 下导致这一项的文件'], action: '按「现象」修对应的文件；只改必要的部分，不要重写整个项目。' };
}

/** 一条失败项拆成的几块（渲染时按预算裁剪）。 */
interface FixItemParts {
  head: string;
  phenomenon: string;
  evidence: string[];
  omitted: number;
  locate?: string;
  action: string;
}

function fixItemPartsFor(index: number, check: VerifyCheck, report: BrowserVerifyReport): FixItemParts {
  const adv = adviceFor(check, report);
  const ev = evidenceFor(check, report);
  return {
    head: `[${index}] ${check.name} · FAIL`,
    phenomenon: check.detail ?? check.name,
    evidence: ev.kept,
    omitted: ev.omitted,
    ...(adv.locate?.length ? { locate: adv.locate.map((l) => truncate(l, LOCATE_MAX)).join('；') } : {}),
    action: adv.action,
  };
}

/**
 * 渲染一条失败项：检查项名 + FAIL / 现象 / 同类报错（去重）/ 定位 / 修复。
 * 超过 budget 时按「先压细节、后压缩动作」的顺序降级，保证这条仍然出现且带上修复动作。
 */
function renderFixItem(p: FixItemParts, budget: number): string {
  const build = (evidence: string[], locate: string | undefined, omitted: number, phenMax: number, actionMax: number): string => {
    const lines = [p.head, `  现象：${truncate(p.phenomenon, phenMax)}`];
    for (const e of evidence) lines.push(`    · ${e}`);
    if (omitted > 0) lines.push(`    ...另省略 ${omitted} 条同类报错`);
    if (locate) lines.push(`  定位：${locate}`);
    lines.push(`  修复：${truncate(p.action, actionMax)}`);
    return lines.join('\n');
  };

  const full = build(p.evidence, p.locate, p.omitted, PHENOMENON_MAX, ACTION_MAX);
  if (full.length <= budget) return full;

  // 1) 同类报错只留第一条（其余仍折叠，条数不变）
  const dropped = Math.max(0, p.evidence.length - 1);
  const oneEvidence = build(p.evidence.slice(0, 1), p.locate, p.omitted + dropped, PHENOMENON_MAX, ACTION_MAX);
  if (oneEvidence.length <= budget) return oneEvidence;
  // 2) 去掉定位行
  const noLocate = build(p.evidence.slice(0, 1), undefined, p.omitted + dropped, PHENOMENON_MAX, ACTION_MAX);
  if (noLocate.length <= budget) return noLocate;
  // 3) 去掉所有同类报错，现象压到 60 字
  const bare = build([], undefined, 0, 60, ACTION_MAX);
  if (bare.length <= budget) return bare;
  // 4) 动作按剩余预算截断（极端窄预算下的兜底）
  const head = `${p.head}\n  现象：${truncate(p.phenomenon, 60)}\n  修复：`;
  return `${head}${truncate(p.action, Math.max(30, budget - head.length))}`;
}

/** 整体结论 + 给用户的一句话。 */
export function summarize(checks: VerifyCheck[]): { ok: boolean; summary: string } {
  const failed = checks.filter((c) => !c.ok);
  if (failed.length === 0) {
    // 文档 / 演示文稿类（issue #44 / 2026-12 slides）的成功文案不该是「页面…」。
    const isSlides = checks.some((c) => c.name.startsWith('verify.slides.'));
    const isOffice = checks.some((c) => c.name.startsWith('verify.docx.') || c.name.startsWith('verify.xlsx.'));
    return {
      ok: true,
      summary: isSlides
        ? 'FinalCheck 验收通过：PPTX 能正常打开，页数符合要求，每页都有内容，中文字体正常，已生成 PDF 与预览图。'
        : isOffice
          ? 'FinalCheck 验收通过：文件能正常打开，内容非空，已生成预览图。'
          : 'FinalCheck 验收通过：页面在桌面和手机上都能正常打开，没有报错。',
    };
  }
  // 挑最严重的一条当总结：优先级表见 VERIFY_CHECK_PRIORITY（与 buildFixPrompt 共用一份）
  const worst = sortChecksByPriority(failed)[0] ?? failed[0]!;
  const rest = failed.length - 1;
  return {
    ok: false,
    summary: `验收没通过：${worst.detail ?? worst.name}${rest > 0 ? `（还有 ${rest} 项问题）` : ''}`,
  };
}

/**
 * 喂回 agent 的修复提示：结构化（检查项 + 现象 + 定位 + 修复动作），按严重程度排序，受字符预算约束。
 *
 * 为什么要结构化：原来只把 detail 一句话平铺成列表，模型看不出「哪一项、哪里、下一步动什么」，
 * 常见结果是改错文件或修了 console 却漏了溢出。现在每条都带定位线索和明确的下一步动作，
 * 并要求用沙箱预装的工具重新生成产物（不是手改 XML）。
 * 同时整条 prompt 有字符上限：验收一次最多能报出十几项，原样拼会到几千字，模型读不完就修不对。
 */
export function buildFixPrompt(report: BrowserVerifyReport): string {
  const failed = sortChecksByPriority(report.checks.filter((c) => !c.ok));
  const isSlides = report.checks.some((c) => c.name.startsWith('verify.slides.'));
  const isOffice = report.checks.some((c) => c.name.startsWith('verify.docx.') || c.name.startsWith('verify.xlsx.'));
  const hasVisual = failed.some((c) => c.name === 'verify.visual');

  const header =
    failed.length === 0
      ? '我做了一轮自动验收，没有发现必须修的问题。'
      : `我做了一轮自动验收，有 ${failed.length} 项没通过（按严重程度从高到低排序），请按每条的「修复」逐条改好后再交付：`;

  // 工具引导沿用原来的口径：告诉模型下一步用什么工具，而不是让它手改产物（XML）。
  const requirements = ['要求：', '- 只改导致上面问题的文件，不要重写整个项目。'];
  if (isSlides) {
    requirements.push(
      '- 改 `/workspace/deck.json` 后重新跑 `node /opt/pptx/build.mjs /workspace/deck.json "/workspace/dist/<标题>.pptx"`；不要做网页。',
      '- 页数按用户要求允许 ±1；每页保留标题和要点，不要把整页塞满文字；中文字体由 helper 固定为 Noto Sans CJK SC。',
      '- 版式只调这一轮，改完直接收尾，不要反复数页数。',
    );
  } else {
    if (hasVisual) {
      requirements.push('- 视觉问题来自截图：`/tmp/.fcloud-shots/desktop.png`（桌面）和 `/tmp/.fcloud-shots/mobile.png`（手机），可以先用 `view_image` 看一眼再改。');
    }
    if (isOffice) {
      requirements.push(
        '- Word 改法：用 `node /opt/office/template.mjs edit` 的 ops（有模板时按模板重新生成），不要手写 XML。',
        '- Excel 改法：改 `/workspace/sheet.json` 后重新跑 `node /opt/xlsx/build.mjs`，不要手写 OOXML。',
      );
    }
    requirements.push('- 手机宽度（390px）下不许出现横向滚动条；用相对路径引用资源，不要以 `/` 开头。');
    requirements.push('- 修完不用自己跑浏览器，直接收尾即可。');
  }
  const footer = requirements.join('\n');

  // 按优先级填块；总长受 FIX_PROMPT_BUDGET 约束，装不下的低优先级项折叠成一行说明。
  const blocks: string[] = [];
  let omittedChecks = 0;
  let usedBlocks = 0;
  const itemRoom = FIX_PROMPT_BUDGET - header.length - footer.length - OMIT_LINE_SLACK - 8;
  for (let i = 0; i < failed.length; i += 1) {
    const check = failed[i]!;
    const itemBudget = Math.min(FIX_ITEM_BUDGET, itemRoom - usedBlocks);
    if (itemBudget < MIN_ITEM_BUDGET) {
      omittedChecks += 1;
      continue;
    }
    // 编号按「实际渲染出来的顺序」连续排（被省略的项不占号，避免模型看到跳号以为漏了内容）
    const block = renderFixItem(fixItemPartsFor(blocks.length + 1, check, report), itemBudget);
    blocks.push(block);
    usedBlocks += block.length + 2; // 块之间的空行
  }

  const compose = (): string => {
    const omitLine =
      omittedChecks > 0 ? `...另有 ${omittedChecks} 项问题因长度限制省略（严重程度更低），先把上面这些修好。` : '';
    return [header, blocks.join('\n\n'), omitLine, footer].filter((part) => part !== '').join('\n\n');
  };
  let text = compose();
  // 兜底：仍超预算就从最低优先级开始丢块（正常情况下上面的预算已经算好，不会走到这里）
  while (text.length > FIX_PROMPT_BUDGET && blocks.length > 0) {
    blocks.pop();
    omittedChecks += 1;
    text = compose();
  }
  return text;
}

/** 截断到 n 字（给 detail 用，避免把整段输出塞给人）。 */
export function truncate(text: string, n: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length <= n ? oneLine : `${oneLine.slice(0, n - 1)}…`;
}

/**
 * 「运行环境没准备好」给用户看的话（issue #66）。
 *
 * 线上任务失败卡片曾直接显示 `沙箱 120s 内未就绪（Pending/ContainerCreating）`，
 * 普通用户看不懂也不该看到。这类基础设施错误只给人话，原始原因走日志 / 管理后台。
 */
export const READY_TIMEOUT_TEXT = '运行环境准备超时，请稍后重试';

/**
 * 把底层异常转成一句人话（issue #40 第 5 条）。
 * 原始内容由调用方用 log 事件输出，这里只负责用户看到的那句。
 */
export function humanizeError(e: unknown): string {
  const raw = (e as Error)?.message ?? String(e);
  const name = (e as Error)?.name ?? '';

  // issue #66：等运行环境超时（Pod 一直 Pending / 拉镜像拉太久）。用户只会看到这一句，
  // 原始原因（相位、拉镜像耗时）由调用方用 log 事件输出，管理后台能看到。
  // 必须排在最前面：原文里带 Sandbox / timeout 等词，被下面的规则接住就会说成别的问题。
  if (name === 'SandboxReadyTimeoutError') return READY_TIMEOUT_TEXT;

  // 3.15.9：模型服务的 HTTP 错误给人话，不再把「LLM 请求失败 HTTP 402: {...}」的原文截断给用户。
  // 走到这里的瞬时错误已经在请求层原地重试过多次（见 llm/retry.ts）。
  const fatal = llmFatalReason(e);
  if (fatal) return LLM_FATAL_TEXT[fatal];
  const http = /^LLM 请求失败 HTTP (\d{3})/.exec(raw);
  if (http) {
    const status = Number(http[1]);
    if (status === 429) return 'AI 服务繁忙（限流），自动重试后仍未恢复';
    if (status >= 500 || status === 408) return 'AI 服务暂时不可用，自动重试后仍未恢复';
    return `AI 服务拒绝了请求（HTTP ${status}）`;
  }

  // 顺序很重要：网络类错误要排在文件类之前，
  // 否则 ECONNRESET 会被 /not found/ 之外的规则误判（历史上就是这样把网络错误说成文件缺失）。
  if (/ECONN|ECONNRESET|socket hang up|fetch failed|ENOTFOUND|ETIMEDOUT/i.test(raw)) return '网络请求失败';
  if (/timeout|timed out/i.test(raw) || name === 'TimeoutError') return '步骤超时，已停止';
  if (/chrome|chromium|browser|devtools|CDP/i.test(raw)) return '验收用的浏览器没能启动';
  if (/ffprobe|moov atom|invalid data|decode/i.test(raw)) return '视频文件无法解码';
  if (/EACCES|permission denied/i.test(raw)) return '没有权限访问需要的文件';
  if (/ENOENT|no such file|not found/i.test(raw)) return '缺少需要的文件';
  if (/sandbox|container|pod/i.test(raw) && /fail|error|not ready/i.test(raw)) return '沙箱执行出错';
  // 归档解压失败（tar 的英文原文绝不能直接给用户，issue #40 第 5 条）
  if (/tar: |Cannot utime|Cannot change mode|Cannot open|gzip|cannot stat/i.test(raw)) return '恢复上一轮的源码失败';

  return truncate(raw || '未知错误', 80);
}
