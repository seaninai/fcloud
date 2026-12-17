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
  // 挑最严重的一条当总结：优先溢出 / 网络，其次 console
  const priority = ['overflow', 'network', 'links', 'video', 'blank', 'font', 'pages', 'pdf', 'aspect', 'preview', 'console', 'open', 'visual'];
  const worst =
    [...failed].sort((a, b) => {
      const ai = priority.findIndex((p) => a.name.endsWith(p));
      const bi = priority.findIndex((p) => b.name.endsWith(p));
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
    })[0] ?? failed[0]!;
  const rest = failed.length - 1;
  return {
    ok: false,
    summary: `验收没通过：${worst.detail ?? worst.name}${rest > 0 ? `（还有 ${rest} 项问题）` : ''}`,
  };
}

/** 喂回 agent 的修复提示（精简成要点，不塞原始输出）。 */
export function buildFixPrompt(report: BrowserVerifyReport): string {
  const lines = ['我做了一轮自动验收，发现下面这些问题，请修好后再交付：'];
  for (const c of report.checks) {
    if (!c.ok) lines.push(`- ${c.detail ?? c.name}`);
  }
  lines.push('');
  lines.push('要求：');
  lines.push('- 只改导致上面问题的文件，不要重写整个项目。');
  if (report.checks.some((c) => c.name.startsWith('verify.slides.'))) {
    lines.push('- 改 `/workspace/deck.json` 后重新跑 `node /opt/pptx/build.mjs /workspace/deck.json "/workspace/dist/<标题>.pptx"`；不要做网页。');
    lines.push('- 页数按用户要求允许 ±1；每页保留标题和要点，不要把整页塞满文字；中文字体由 helper 固定为 Noto Sans CJK SC。');
    lines.push('- 版式只调这一轮，改完直接收尾，不要反复数页数。');
  } else {
    if (report.checks.some((c) => c.name === 'verify.visual' && !c.ok)) {
      lines.push('- 视觉问题来自截图：`/tmp/.fcloud-shots/desktop.png`（桌面）和 `/tmp/.fcloud-shots/mobile.png`（手机），可以先用 `view_image` 看一眼再改。');
    }
    lines.push('- 手机宽度（390px）下不许出现横向滚动条；用相对路径引用资源，不要以 `/` 开头。');
    lines.push('- 修完不用自己跑浏览器，直接收尾即可。');
  }
  return lines.join('\n');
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
