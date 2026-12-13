// 3.10.0 视觉验收：把桌面 / 手机截图交给模型看一眼。
//
// 之前的 FinalCheck 全靠程序判定（控制台报错、资源失败、横向溢出、断链），截图只给人看。
// 程序查不出「文字和背景几乎同色」「按钮被图片盖住」「手机上元素挤成一团」「页面基本是空的」。
// 这里只让模型报**严重**问题（会让用户觉得页面坏了的），审美偏好不算，避免为了小事反复返工。
// 任何失败（模型报错、输出不是 JSON）都跳过视觉检查，不影响任务。
import type { LLMClient, TokenUsage, UserContentPart } from '../llm/types.js';
import { truncate, type VerifyCheck, type ViewportReport } from './report.js';

export const VISUAL_CHECK_NAME = 'verify.visual';
/** 单张截图超过这个大小就不发（截图已缩放、高度封顶，正常几百 KB）。 */
const VISUAL_MAX_SHOT_BYTES = 4 * 1024 * 1024;

export const VISUAL_SYSTEM_PROMPT = [
  '你是网页的视觉验收员。你会看到同一个网页在桌面（1440 宽）和手机（390 宽）下的截图（截图可能只截到页面上半部分）。',
  '只找会让普通用户觉得「页面坏了 / 没法用」的**严重**问题：',
  '- 文字看不清：文字和背景颜色几乎一样、字被图片或别的元素盖住；',
  '- 元素重叠、错位：按钮 / 标题 / 卡片互相压住，或挤出屏幕被截断；',
  '- 页面基本是空的、大片空白，或者主体内容没显示出来；',
  '- 图片裂开（显示破图标或替代文字），或者占位符文字没替换（如 Lorem ipsum、TODO、{{title}}）；',
  '- 手机版排版明显错乱（例如三列卡片挤在 390 宽里、文字竖排一字一行）；',
  '- 页面内容和用户的需求明显不符（主题完全不对）。',
  '不算问题：配色 / 字体 / 留白等审美偏好、可以更好看的地方、截图没截到的部分。拿不准就不报。',
  '只输出一个 JSON 对象，不要别的文字：',
  '{"blocking": ["严重问题，每条一句话，写清在桌面还是手机、哪个位置"], "minor": ["可选：小问题"]}',
  '没有严重问题时 blocking 为空数组。问题描述用和用户需求相同的语言写（需求是英文就写英文）。',
].join('\n');

export interface VisualReviewResult {
  /** null = 没做成（没有截图 / 模型出错 / 输出解析不了），调用方跳过。 */
  check: VerifyCheck | null;
  blocking: string[];
  minor: string[];
  usage: TokenUsage;
  /** 没做成时的原因（只进日志）。 */
  skipped?: string;
}

/** 从模型输出里取 JSON（容忍 ```json 包裹和前后多余文字）。 */
export function parseVisualOutput(text: string): { blocking: string[]; minor: string[] } | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as { blocking?: unknown; minor?: unknown };
    const list = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()).slice(0, 8) : [];
    if (!Array.isArray(parsed.blocking)) return null;
    return { blocking: list(parsed.blocking), minor: list(parsed.minor) };
  } catch {
    return null;
  }
}

export async function runVisualReview(opts: {
  llm: LLMClient;
  /** 用户的原始需求（判断「主题完全不对」用）。 */
  prompt: string;
  viewports: ViewportReport[];
  signal?: AbortSignal;
  tag?: string;
}): Promise<VisualReviewResult> {
  const empty: TokenUsage = { promptTokens: 0, completionTokens: 0 };
  const shots = opts.viewports.filter((v) => v.screenshot && v.screenshot.byteLength > 0 && v.screenshot.byteLength <= VISUAL_MAX_SHOT_BYTES);
  if (shots.length === 0) return { check: null, blocking: [], minor: [], usage: empty, skipped: '没有截图' };

  const parts: UserContentPart[] = [{ type: 'text', text: `用户的需求：${truncate(opts.prompt, 600)}\n下面是截图，按顺序：${shots.map((v) => `${v.name === 'desktop' ? '桌面' : '手机'}（${v.width} 宽）`).join('、')}。` }];
  for (const v of shots) {
    parts.push({ type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from(v.screenshot!).toString('base64')}` } });
  }
  let res;
  try {
    res = await opts.llm.complete({
      messages: [{ role: 'system', content: VISUAL_SYSTEM_PROMPT }, { role: 'user', content: parts }],
      // 思考模型先推理再回答：4000 时实测 9 次里有 3 次推理用光额度、没有结论
      maxOutputTokens: 16000,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.tag ? { tag: opts.tag } : {}),
    });
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    return { check: null, blocking: [], minor: [], usage: empty, skipped: `模型调用失败：${truncate((e as Error).message, 200)}` };
  }
  const parsed = parseVisualOutput(res.content);
  if (!parsed) return { check: null, blocking: [], minor: [], usage: res.usage, skipped: `输出不是 JSON：${truncate(res.content, 200)}` };
  const check: VerifyCheck = parsed.blocking.length === 0
    ? { name: VISUAL_CHECK_NAME, ok: true, detail: '视觉检查通过：截图里没有看到严重的显示问题' }
    : { name: VISUAL_CHECK_NAME, ok: false, detail: truncate(`视觉检查发现：${parsed.blocking.join('；')}`, 300) };
  return { check, ...parsed, usage: res.usage };
}
