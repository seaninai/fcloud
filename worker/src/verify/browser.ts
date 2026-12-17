// 验收编排（issue #40）：worker 侧调用沙箱里跑验收脚本，把结果整理成结构化报告。
//
// 分层：
//   script.ts   → 生成在沙箱里跑的 JS（CDP 驱动 chromium）
//   browser.ts  → 写脚本进沙箱、exec 跑、解析 stdout、读回截图
//   report.ts   → 原始数据 → checks / 人话 summary
import type { Sandbox } from '@fcloud/shared';
import {
  checksForLinks,
  checksForViewport,
  summarize,
  type BrowserVerifyReport,
  type LinkReport,
  type ViewportReport,
  type VerifyCheck,
} from './report.js';
import {
  VERIFY_PORT,
  VERIFY_RESULT_PREFIX,
  VERIFY_SCRIPT_PATH,
  VERIFY_SHOT_DIR,
  buildVerifyScript,
} from './script.js';

export { runVideoVerify } from './video.js';

/** 两个视口：桌面 1440×900、手机 390×844（issue 指定）。 */
export const DEFAULT_VIEWPORTS = [
  { name: 'desktop' as const, width: 1440, height: 900 },
  { name: 'mobile' as const, width: 390, height: 844 },
] as const;

/** 脚本里 viewports 的原始形状（含截图路径，没有二进制）。 */
interface RawViewport {
  name: 'desktop' | 'mobile';
  width: number;
  height: number;
  consoleErrors: Array<{ text: string; url?: string }>;
  failedRequests: Array<{ url: string; status?: number; reason?: string }>;
  overflowPx: number;
  screenshotPath?: string;
  /** 3.21 试玩：像游戏的页面会点「开始」并按几秒键；报错已并进 consoleErrors。 */
  smoke?: { played: boolean; button?: string; errors?: number };
}

interface RawResult {
  viewports: RawViewport[];
  links: LinkReport | null;
}

/** 进度事件回调：每验收一项发一次 tool 事件。 */
export type VerifyProgress = (e: {
  name: string;
  summary: string;
  ok: boolean;
  durationMs: number;
}) => void;

export interface RunBrowserVerifyOptions {
  sandbox: Sandbox;
  /** 子路径前缀，模拟线上 /p/<taskId>/。 */
  basePath: string;
  page?: string;
  /** 默认桌面 + 手机。 */
  viewports?: Array<{ name: 'desktop' | 'mobile'; width: number; height: number }>;
  checkLinks?: boolean;
  onProgress?: VerifyProgress;
  /** 整体超时（毫秒），默认 180 秒。 */
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * 在沙箱里跑一次浏览器验收。
 * 失败（浏览器起不来 / 脚本报错）时抛出，由调用方给人话。
 */
export async function runBrowserVerify(opts: RunBrowserVerifyOptions): Promise<BrowserVerifyReport> {
  const viewports = opts.viewports ?? [...DEFAULT_VIEWPORTS];
  const page = opts.page ?? '/index.html';
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const script = buildVerifyScript({
    port: VERIFY_PORT,
    basePath: opts.basePath,
    page,
    viewports,
    checkLinks: opts.checkLinks ?? true,
  });

  // 1. 脚本落盘（清掉上次的截图，避免读到旧图）
  await opts.sandbox.writeFile(VERIFY_SCRIPT_PATH, script);
  await opts.sandbox.exec(`rm -rf ${VERIFY_SHOT_DIR}`, { timeoutMs: 30_000 });

  // 2. 跑
  const started = Date.now();
  const res = await opts.sandbox.exec(`node ${VERIFY_SCRIPT_PATH}`, {
    cwd: '/workspace',
    timeoutMs,
  });

  if (res.exitCode !== 0) {
    // 把 stderr 收敛成一句能进日志的（原始内容由调用方放 log 事件）
    const tail = (res.stderr || res.stdout || '').split('\n').filter((l) => l.trim() !== '').slice(-3).join(' / ');
    throw new BrowserVerifyError(`验收脚本执行失败（exit ${res.exitCode}）：${tail.slice(0, 400)}`, res.stderr);
  }

  // 3. 解析 VERIFY_RESULT 行
  const line = (res.stdout || '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith(VERIFY_RESULT_PREFIX));
  if (!line) {
    throw new BrowserVerifyError('验收脚本没有输出结果', res.stdout ?? '');
  }
  let raw: RawResult;
  try {
    raw = JSON.parse(line.slice(VERIFY_RESULT_PREFIX.length)) as RawResult;
  } catch (e) {
    throw new BrowserVerifyError(`验收结果解析失败：${(e as Error).message}`, line);
  }

  // 4. 读回截图（失败不致命：没有截图只是少一张图）
  const shotElapsed = Date.now();
  const outViewports: ViewportReport[] = [];
  for (const v of raw.viewports) {
    let screenshot: Uint8Array | undefined;
    if (v.screenshotPath) {
      try {
        screenshot = await opts.sandbox.readFile(v.screenshotPath);
      } catch {
        screenshot = undefined;
      }
    }
    outViewports.push({
      name: v.name,
      width: v.width,
      height: v.height,
      consoleErrors: v.consoleErrors ?? [],
      failedRequests: v.failedRequests ?? [],
      overflowPx: Number(v.overflowPx) || 0,
      screenshot,
    });
  }

  // 5. 拼 checks + 总结
  const checks: VerifyCheck[] = [];
  for (const v of outViewports) {
    checks.push(...checksForViewport(v));
  }
  checks.push(...checksForLinks(raw.links ?? undefined));
  const { ok, summary } = summarize(checks);

  // 6. 进度事件（每项一条，带真实耗时：整轮耗时按项数摊，读截图单独记）
  const perCheck = Math.round((shotElapsed - started) / Math.max(1, checks.length));
  for (const c of checks) {
    opts.onProgress?.({
      name: c.name,
      summary: c.detail ?? (c.ok ? '通过' : '未通过'),
      ok: c.ok,
      durationMs: perCheck,
    });
  }

  return { ok, checks, viewports: outViewports, links: raw.links ?? undefined, summary };
}

/** 验收脚本本身出错（区别于「页面不合格」）：这类要当基础设施错误，走 retry / humanize。 */
export class BrowserVerifyError extends Error {
  constructor(message: string, readonly raw?: string) {
    super(message);
    this.name = 'BrowserVerifyError';
  }
}
