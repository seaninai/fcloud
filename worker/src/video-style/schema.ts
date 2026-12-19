// 参考视频「风格单」的结构定义与解析（调研报告模块 3 的 3.5 节）。
//
// 这一层只做两件事：
//   1. 定义 VideoStyleSpec —— 多模态模型看完 contact sheet 后要填的结构；
//   2. 把模型的自由文本输出解析成它（宽容、**永不抛**）。
//
// 为什么不用 zod：仓库没有这个依赖（报告 3.5 建议 zod，但引依赖要动 lockfile）。
// 这里的校验规则很窄（十几个字段、几类枚举），手写比引依赖可控，也更容易按「模型输出常见跑偏」
// 做宽容处理（例如 9:16 写成 "9:16" / "vertical"、时长写 "21.5s"）。
//
// 与 verify/report.ts 同一个原则：**不碰网络、不碰沙箱、不读文件**，纯逻辑，单测覆盖。

/** 分镜里出现的一类画面布局。 */
export const SCENE_LAYOUTS = [
  'title-card', // 标题卡：大字居中，常配副标题
  'text-only', // 纯文字排版
  'image-full', // 整屏画面 / 实拍
  'image-split', // 左右或上下分屏
  'stat-number', // 大数字 / 数据强调
  'list-bullets', // 要点列表
  'comparison', // 对比（前后 / 左右方案）
  'chart', // 图表
  'capture-ui', // 屏幕录制 / UI 演示
  'other', // 其它（模型说不清时用它，别硬塞进上面某个）
] as const;
export type SceneLayout = (typeof SCENE_LAYOUTS)[number];

/** 文字入场动效。 */
export const TEXT_ENTRANCES = [
  'none', // 一上来就在，没有入场
  'fade-in',
  'slide-up',
  'slide-in',
  'scale-pop',
  'typewriter',
  'mask-reveal',
  'other',
] as const;
export type TextEntrance = (typeof TEXT_ENTRANCES)[number];

/** 转场风格（镜与镜之间怎么切）。 */
export const TRANSITION_TYPES = [
  'cut', // 硬切
  'fade', // 淡入淡出
  'slide', // 推拉
  'zoom', // 缩放
  'wipe', // 擦除
  'mixed', // 多种混用（说不出单一风格时）
  'other',
] as const;
export type TransitionType = (typeof TRANSITION_TYPES)[number];

/** 色板的语义角色。 */
export const COLOR_ROLES = ['bg', 'text', 'accent', 'secondary', 'other'] as const;
export type ColorRole = (typeof COLOR_ROLES)[number];

/** 一个分镜（镜）。 */
export interface VideoScene {
  /** 从 1 开始的镜内序号，解析阶段按数组顺序补。 */
  id: string;
  /** 起始秒。 */
  startS: number;
  /** 结束秒；必须大于 startS。 */
  endS: number;
  /** 这一镜的画面布局。 */
  layout: SceneLayout;
  /** 画面里出现的元素（一句话一个，用于知道「有什么」）。 */
  elements: string[];
  /** 这一镜里出现的文字（原样抄，别翻译）；没有文字就是空数组。 */
  text: string[];
  /** 文字动效要点（人话，如「标题缩放弹出，副标题延迟 4 帧淡入」）。 */
  textMotion: string[];
  /** 这一镜结束时的转场；模型没给就是 null。 */
  transitionOut: TransitionType | null;
}

/** 结构化风格单：一个参考视频「长什么样、怎么动」。 */
export interface VideoStyleSpec {
  /** 时长（秒）。 */
  durationS: number;
  /** 分辨率：宽（像素）。模型没给时是 0，调用方应优先用 ffprobe 的值覆盖。 */
  width: number;
  /** 分辨率：高（像素）。模型没给时是 0。 */
  height: number;
  /** 帧率。 */
  fps: number;
  /** 画幅比，如 "9:16"；由宽高推断或按模型给的归一。 */
  aspect: string;
  /** 色调：主色在前，1–6 个。 */
  palette: Array<{ hex: string; role: ColorRole }>;
  /** 字体 / 排版气质（人话，如「无衬线、全大写、粗体、大字距」）。 */
  typography: string;
  /** 节奏：整体快慢。 */
  pacing: 'very-fast' | 'fast' | 'medium' | 'slow';
  /** 平均镜头时长（秒）；由 durationS / scenes 数量反推，不信模型自算的。 */
  avgShotS: number;
  /** 主要转场风格。 */
  transition: TransitionType;
  /** 分镜数组，至少 1 个。 */
  scenes: VideoScene[];
  /** 模型自评的把握程度，可选。 */
  confidence?: 'high' | 'medium' | 'low';
}

/** 解析失败的原因（只用于日志 / 管理后台，不抛给用户）。 */
export interface ParseFailure {
  ok: false;
  reason: string;
  /** 找到但校验失败的 JSON 样子（截断），排查用。 */
  snippet?: string;
}

export type ParseResult = { ok: true; spec: VideoStyleSpec } | ParseFailure;

const MIN_SCENES = 1;
const MAX_SCENES = 60;
const MAX_PALETTE = 6;
const MIN_DURATION_S = 0.2;
const FALLBACK_TEXT = '未说明';

/**
 * 从模型输出里抽出 JSON 对象。
 *
 * 模型常见三种形态都要认：
 *   1. 干净 JSON：`{ ... }`
 *   2. 围栏代码块：```json\n{ ... }\n```（也可能写 ``` 不带语言）
 *   3. 前言后语：「好的，这是风格单：\n```json\n{...}\n```\n以上。」
 *
 * 返回第一个能解析成对象的候选；都不行返 null。
 */
export function extractJsonObject(rawText: string): { value: unknown; source: string } | null {
  if (typeof rawText !== 'string' || rawText.trim() === '') return null;
  const candidates: string[] = [];

  // 1) 围栏代码块（非贪婪逐个取，避免把多个块拼在一起）
  const fence = /```(?:json|jsonc|JSON)?\s*([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = fence.exec(rawText)) !== null) {
    const body = m[1]?.trim();
    if (body) candidates.push(body);
  }

  // 2) 原文里第一个 { 到最后一个 } —— 覆盖「没有围栏、前后有客套话」
  const first = rawText.indexOf('{');
  const last = rawText.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(rawText.slice(first, last + 1));

  // 3) 原文本身
  candidates.push(rawText.trim());

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { value: parsed, source: candidate };
      }
    } catch {
      // 换下一个候选
    }
  }
  return null;
}

/** 宽容取数：数字、"21.5"、"21.5s"、"２１．５" 都认；否则 undefined。 */
function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return undefined;
  // 全角数字 / 全角点 / 全角逗号 / 加号 → 半角，再去掉单位
  const cleaned = value
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[＋]/g, '+')
    .replace(/[．，]/g, '.')
    .replace(/\s+/g, '');
  const match = /^[+-]?\d+(\.\d+)?/.exec(cleaned);
  if (!match) return undefined;
  const n = Number(match[0]);
  return Number.isFinite(n) ? n : undefined;
}

/** 宽容取字符串：非空白的才算；对象取 text|content|label|value。 */
function str(value: unknown, maxLen = 400): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  let s: string | undefined;
  if (typeof value === 'string') s = value;
  else if (value && typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    const v = rec.text ?? rec.content ?? rec.label ?? rec.value ?? rec.style;
    if (typeof v === 'string') s = v;
    else if (typeof rec.name === 'string') s = rec.name;
  }
  if (s === undefined) return undefined;
  const oneLine = s.replace(/\s+/g, ' ').trim();
  if (!oneLine) return undefined;
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen - 1)}…` : oneLine;
}

/** 宽容取字符串数组：字符串 / 单个字符串 / 对象数组（取 text|content|label|value）。 */
function strList(value: unknown, limit = 8, maxLen = 160): string[] {
  const out: string[] = [];
  const push = (v: unknown): void => {
    const s = str(v, maxLen);
    if (s) out.push(s);
  };
  if (Array.isArray(value)) for (const v of value) push(v);
  else push(value);
  return out.slice(0, limit);
}

/** 归一化枚举：先按原值比对，再按别名，最后按包含关系。 */
function pickEnum<T extends readonly string[]>(
  candidates: T,
  value: unknown,
  aliases: Record<string, T[number]>,
): T[number] | undefined {
  const raw = str(value, 80)?.toLowerCase();
  if (!raw) return undefined;
  const normalized = raw.replace(/[_/]+/g, '-').replace(/\s+/g, '-');
  if ((candidates as readonly string[]).includes(normalized)) return normalized as T[number];
  if (aliases[normalized]) return aliases[normalized];
  // 「slide-up-title」这类复合写法：按包含关系兜底
  for (const key of Object.keys(aliases)) {
    if (normalized.includes(key)) return aliases[key];
  }
  return undefined;
}

const LAYOUT_ALIASES: Record<string, SceneLayout> = {
  'title-card': 'title-card',
  title: 'title-card',
  titlecard: 'title-card',
  cover: 'title-card',
  opening: 'title-card',
  'text-only': 'text-only',
  text: 'text-only',
  'text-card': 'text-only',
  caption: 'text-only',
  'image-full': 'image-full',
  image: 'image-full',
  photo: 'image-full',
  fullscreen: 'image-full',
  broll: 'image-full',
  'image-split': 'image-split',
  split: 'image-split',
  'split-screen': 'image-split',
  'stat-number': 'stat-number',
  stat: 'stat-number',
  number: 'stat-number',
  metric: 'stat-number',
  'list-bullets': 'list-bullets',
  list: 'list-bullets',
  bullets: 'list-bullets',
  points: 'list-bullets',
  comparison: 'comparison',
  compare: 'comparison',
  'before-after': 'comparison',
  chart: 'chart',
  graph: 'chart',
  data: 'chart',
  'capture-ui': 'capture-ui',
  ui: 'capture-ui',
  screencast: 'capture-ui',
  other: 'other',
};

const ENTRANCE_ALIASES: Record<string, TextEntrance> = {
  none: 'none',
  static: 'none',
  instant: 'none',
  'fade-in': 'fade-in',
  fade: 'fade-in',
  'slide-up': 'slide-up',
  rise: 'slide-up',
  'slide-in': 'slide-in',
  'scale-pop': 'scale-pop',
  pop: 'scale-pop',
  spring: 'scale-pop',
  zoom: 'scale-pop',
  typewriter: 'typewriter',
  typing: 'typewriter',
  'mask-reveal': 'mask-reveal',
  mask: 'mask-reveal',
  other: 'other',
};

const TRANSITION_ALIASES: Record<string, TransitionType> = {
  cut: 'cut',
  'hard-cut': 'cut',
  none: 'cut',
  instant: 'cut',
  fade: 'fade',
  dissolve: 'fade',
  slide: 'slide',
  push: 'slide',
  pan: 'slide',
  wipe: 'wipe',
  zoom: 'zoom',
  scale: 'zoom',
  mixed: 'mixed',
  various: 'mixed',
  other: 'other',
};

const COLOR_ROLE_ALIASES: Record<string, ColorRole> = {
  bg: 'bg',
  background: 'bg',
  base: 'bg',
  text: 'text',
  foreground: 'text',
  fg: 'text',
  title: 'text',
  accent: 'accent',
  primary: 'accent',
  brand: 'accent',
  highlight: 'accent',
  secondary: 'secondary',
  support: 'secondary',
  other: 'other',
};

const PACING_ALIASES: Record<string, VideoStyleSpec['pacing']> = {
  'very-fast': 'very-fast',
  'ultra-fast': 'very-fast',
  veryfast: 'very-fast',
  fast: 'fast',
  quick: 'fast',
  medium: 'medium',
  moderate: 'medium',
  normal: 'medium',
  slow: 'slow',
};

/** 归一化十六进制颜色：`#abc` → `#AABBCC`；`rgb(37,37,39)` 也认；认不出来返 undefined。 */
export function normalizeHex(value: unknown): string | undefined {
  const raw = str(value, 40);
  if (!raw) return undefined;
  const hex = /^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(raw.replace(/\s+/g, ''));
  if (hex) {
    const body = hex[1]!.toUpperCase();
    if (body.length === 3) return `#${body[0]}${body[0]}${body[1]}${body[1]}${body[2]}${body[2]}`;
    // 8 位带 alpha：丢掉 alpha（这里只要颜色）
    return `#${body.slice(0, 6)}`;
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i.exec(raw);
  if (rgb) {
    const parts = [rgb[1]!, rgb[2]!, rgb[3]!].map((n) => Math.min(255, Math.max(0, Number(n))));
    return `#${parts.map((n) => n.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  }
  return undefined;
}

/** 从宽高推断画幅（找最接近的常见比例；太怪就用「宽:高」）。 */
export function inferAspect(width: number, height: number): string {
  const common: Array<[string, number]> = [
    ['9:16', 9 / 16],
    ['16:9', 16 / 9],
    ['1:1', 1],
    ['4:5', 4 / 5],
    ['3:4', 3 / 4],
    ['4:3', 4 / 3],
    ['21:9', 21 / 9],
  ];
  const ratio = width / height;
  for (const [label, target] of common) {
    if (Math.abs(ratio - target) <= 0.02) return label;
  }
  return `${width}:${height}`;
}

/** 帧率宽容解析：`30/1`、`29.97`、`30` 都认。 */
export function parseFps(value: unknown): number | undefined {
  if (typeof value === 'string') {
    const fraction = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(value.trim());
    if (fraction) {
      const den = Number(fraction[2]);
      if (den > 0) {
        const fps = Number(fraction[1]) / den;
        return Number.isFinite(fps) && fps > 0 ? round2(fps) : undefined;
      }
    }
  }
  const n = num(value);
  return n !== undefined && n > 0 ? round2(n) : undefined;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * 把分镜起止修成单调、不重叠、不超出时长。
 *
 * 模型经常抄错：endS 与上一镜相同、endS 超过总时长、整段只写 endS 不写 startS。
 * 这里按「上一镜的 endS 之后」继续推，保证 scenes 加起来能铺满整条视频。
 */
function clampScenes(scenes: VideoScene[], durationS: number): VideoScene[] {
  const out: VideoScene[] = [];
  let cursor = 0;
  for (const scene of scenes) {
    const startS = Math.max(cursor, Math.min(scene.startS, durationS));
    const endS = Math.min(durationS, Math.max(startS + 0.1, scene.endS));
    if (endS <= startS) continue;
    cursor = endS;
    out.push({
      ...scene,
      id: String(out.length + 1),
      startS: round2(startS),
      endS: round2(endS),
    });
  }
  return out;
}

/**
 * 校验并归一化。成功返 { spec }，失败返 { ok:false, reason }。
 *
 * 分成两步（而不是直接返 null）是为了让调用方拿到「为什么失败」写进日志 ——
 * 线上只看到「风格提取失败」是没法排查的。
 */
export function validateSpec(value: unknown, fallbackDurationS?: number): { spec: VideoStyleSpec } | ParseFailure {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: '顶层不是 JSON 对象' };
  }
  const root = value as Record<string, unknown>;

  // 有些模型会把结果包在 result / style / output / spec 里
  const looksLikeSpec = Boolean(root.scenes ?? root.shots ?? root.durationS ?? root.duration);
  const body = looksLikeSpec
    ? root
    : (root.result ?? root.style ?? root.output ?? root.spec);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, reason: '没有 scenes / shots 字段（也没包在 result / style / output 里）' };
  }
  const src = body as Record<string, unknown>;

  // ── 时长：模型给不出时用 ffprobe 的值（调用方传进来），仍没有就失败
  const rawDuration = num(src.durationS ?? src.duration ?? src.lengthS ?? src.length);
  const durationS = rawDuration !== undefined && rawDuration >= MIN_DURATION_S ? rawDuration : fallbackDurationS;
  if (!durationS || !Number.isFinite(durationS) || durationS < MIN_DURATION_S) {
    return { ok: false, reason: '缺少可信的时长（durationS）' };
  }

  // ── 分辨率 / 帧率 / 画幅
  const width = num(src.width ?? src.w);
  const height = num(src.height ?? src.h);
  let w: number | undefined;
  let h: number | undefined;
  if (width !== undefined && height !== undefined && width > 0 && height > 0) {
    w = Math.round(width);
    h = Math.round(height);
  } else {
    const resolution = str(src.resolution, 40);
    const res = resolution ? /(\d{1,5})\s*[x×*]\s*(\d{1,5})/i.exec(resolution) : null;
    if (res) {
      w = Number(res[1]);
      h = Number(res[2]);
    }
  }
  const fps = parseFps(src.fps ?? src.frameRate ?? src.frame_rate) ?? 30;
  const aspectRaw = str(src.aspect ?? src.aspectRatio ?? src.aspect_ratio, 20);
  const aspect =
    (aspectRaw && /^\d{1,3}:\d{1,3}$/.test(aspectRaw) ? aspectRaw : undefined) ??
    (w && h ? inferAspect(w, h) : undefined) ??
    '9:16';

  // ── 色板
  const rawPalette = src.palette ?? src.colors ?? src.paletteColors;
  const palette: Array<{ hex: string; role: ColorRole }> = [];
  if (Array.isArray(rawPalette)) {
    for (const item of rawPalette) {
      let hex: string | undefined;
      let role: ColorRole = 'other';
      if (typeof item === 'string') {
        hex = normalizeHex(item);
      } else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        hex = normalizeHex(rec.hex ?? rec.color ?? rec.value);
        role = pickEnum(COLOR_ROLES, rec.role ?? rec.name ?? rec.use, COLOR_ROLE_ALIASES) ?? 'other';
      }
      // 同一颜色重复出现只留第一次（模型常把 accent 写两遍）
      if (hex && !palette.some((p) => p.hex === hex) && palette.length < MAX_PALETTE) {
        palette.push({ hex, role });
      }
    }
  }
  // 色板为空不算失败（黑白片也可能），但下游要把色板映射成 CSS 变量，不能给空数组
  if (palette.length === 0) palette.push({ hex: '#000000', role: 'bg' });

  // ── 字体 / 排版气质
  const typography = str(src.typography ?? src.type ?? src.font, 400) ?? FALLBACK_TEXT;

  // ── 节奏
  const pacing = pickEnum(['very-fast', 'fast', 'medium', 'slow'] as const, src.pacing ?? src.rhythm, PACING_ALIASES) ?? 'medium';

  // ── 转场
  const transition = pickEnum(TRANSITION_TYPES, src.transition ?? src.transitionStyle ?? src.transitions, TRANSITION_ALIASES) ?? 'cut';

  // ── 分镜
  const rawScenes = src.scenes ?? src.shots;
  if (!Array.isArray(rawScenes) || rawScenes.length < MIN_SCENES) {
    return { ok: false, reason: 'scenes / shots 不是数组或为空' };
  }
  if (rawScenes.length > MAX_SCENES) {
    return { ok: false, reason: `分镜过多（${rawScenes.length} > ${MAX_SCENES}）` };
  }
  const scenes: VideoScene[] = [];
  for (const item of rawScenes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const startS = num(rec.startS ?? rec.start ?? rec.from);
    const endS = num(rec.endS ?? rec.end ?? rec.to);
    if (startS === undefined || endS === undefined) continue;
    scenes.push({
      id: String(scenes.length + 1),
      startS,
      endS,
      layout: pickEnum(SCENE_LAYOUTS, rec.layout ?? rec.kind ?? rec.type, LAYOUT_ALIASES) ?? 'other',
      elements: strList(rec.elements ?? rec.items, 8, 120),
      text: strList(rec.text ?? rec.captions ?? rec.titles, 8, 120),
      textMotion: strList(rec.textMotion ?? rec.motion ?? rec.textAnimations ?? rec.animations, 6, 160),
      transitionOut: pickEnum(TRANSITION_TYPES, rec.transitionOut ?? rec.transition, TRANSITION_ALIASES) ?? null,
    });
  }
  if (scenes.length < MIN_SCENES) {
    return { ok: false, reason: '没有一个分镜同时给了 startS 与 endS' };
  }

  const clamped = clampScenes(scenes, durationS);
  if (clamped.length < MIN_SCENES) {
    return { ok: false, reason: '分镜起止时间全部无效（endS 必须大于 startS）' };
  }

  // avgShotS 由分镜反推：报告 3.7 第 7 条「别让模型写时长/帧数」，模型算的经常对不上
  const avgShotS = round2(durationS / clamped.length);

  const confidence = pickEnum(['high', 'medium', 'low'] as const, src.confidence, {
    high: 'high',
    medium: 'medium',
    low: 'low',
    sure: 'high',
    unsure: 'low',
  });

  return {
    spec: {
      durationS: round2(durationS),
      width: w ?? 0,
      height: h ?? 0,
      fps,
      aspect,
      palette,
      typography,
      pacing,
      avgShotS,
      transition,
      scenes: clamped,
      ...(confidence ? { confidence } : {}),
    },
  };
}

/**
 * 宽容解析模型输出 → VideoStyleSpec。
 *
 * **永不抛异常**：模型输出什么都能进来（空串、半截 JSON、三个代码块、说了一堆废话）。
 * 解析不出来返 null，调用方按「这一轮风格提取失败」处理（重试一次 / 退回默认模板），
 * 绝不能让一个解析问题把整条任务打成失败。
 *
 * @param rawText 模型原始输出（可能含 ```json 围栏、前言后语）
 * @param fallbackDurationS ffprobe 测出的时长；模型没给时长时用它兜底
 */
export function parseVideoStyleOutput(rawText: string, fallbackDurationS?: number): VideoStyleSpec | null {
  const parsed = parseVideoStyleWithReason(rawText, fallbackDurationS);
  return parsed.ok ? parsed.spec : null;
}

/** 与 parseVideoStyleOutput 相同，但失败时带回原因（给日志 / 管理后台排查用）。 */
export function parseVideoStyleWithReason(rawText: string, fallbackDurationS?: number): ParseResult {
  try {
    const found = extractJsonObject(rawText);
    if (!found) return { ok: false, reason: '输出里找不到合法 JSON 对象' };
    const result = validateSpec(found.value, fallbackDurationS);
    if ('ok' in result) {
      return { ok: false, reason: result.reason, snippet: found.source.slice(0, 600) };
    }
    return { ok: true, spec: result.spec };
  } catch (error) {
    // 兜底：真出了没预料到的异常，也只当解析失败，不影响调用方
    return { ok: false, reason: `解析异常：${(error as Error).message.slice(0, 160)}` };
  }
}

/** 归一化文字动效名（下游把 textMotion 要点映射到 spring 参数时会用到）。 */
export function normalizeTextEntrance(value: unknown): TextEntrance | undefined {
  return pickEnum(TEXT_ENTRANCES, value, ENTRANCE_ALIASES);
}
