// 参考视频 → 抽帧测距（调研报告模块 3 的 3.4 / 3.6 节，组合 A 的第 1–2 步）。
//
// 这一层只**生成命令**、**解析结果**，不调用 sandbox —— 命令由调用方通过
// `sandbox.exec(cmd, { timeoutMs })` 执行。这样单测不需要 Docker / k8s，也能在
// 没有沙箱的开发机上把命令生成与解析逻辑测干净。
//
// 三条硬约束（都来自本机实测与报告）：
//   1. **零 Python / PyTorch**：只用 ffmpeg / ffprobe。PySceneDetect 在 0.5–1.5 核上慢 5–25 倍、
//      还要 python3 + opencv（镜像只有 node），报告 3.7 第 2 条明确不装。
//   2. **512Mi 可跑**：`select` / `tile` / `scale` 都是流式滤镜，不需要整段解码进内存；
//      contact sheet 用 360px 小格 + JPEG q:v 3（实测 9 格 1080×1920 仅 40KB）。
//   3. **一条命令只有一张图**：模型只看 1 张 3×3 sheet（报告 3.1：12 张独立帧 ≈ 18k token，
//      1 张 sheet ≈ 1.5k，省 ~90%）。绝不导出逐帧 jpg —— 报告 3.7b 记了「场景帧导出 86MB 图」的坑。
//
// 安全：所有路径参数一律过 shellQuote（sandbox/paths.ts 的单引号实现），
// 绝不让模型可控的文件名把命令拆开。

import { shellQuote } from '../sandbox/paths.js';

/** 每格宽度（像素）。3 列 → sheet 宽 1080px。 */
export const SHEET_TILE_WIDTH = 360;
/** 网格边长：3×3。 */
export const SHEET_GRID = 3;
/** 总格数。 */
export const SHEET_CELLS = SHEET_GRID * SHEET_GRID; // 9
/** 场景帧少于这个数就回退均匀采样（用户要求：不足 4 帧回退）。 */
export const MIN_SCENE_FRAMES = 4;
/** 场景切换阈值（报告 3.4 实测：0.15–0.4 对 1080p 硬切全部检出 6/7）。 */
export const SCENE_THRESHOLD = 0.3;
/** JPEG 质量（ffmpeg -q:v，2 最好 / 31 最差）；3 实测 9 格 40KB。 */
export const SHEET_JPEG_Q = 3;
/** 时间戳字号（**实测关键**：14px 会糊成方块，26px 才清晰可读）。 */
export const TIMESTAMP_FONT_SIZE = 26;
/** 时间戳内缩（像素）：贴边会被截断，40px 在 360px 格宽下留白合适。 */
export const TIMESTAMP_INSET_PX = 40;

/** ffprobe 解析出来的视频元数据。 */
export interface VideoMeta {
  /** 时长（秒）。 */
  durationS: number;
  /** 宽（像素）；手机拍摄带旋转元数据时**已按显示方向交换**。 */
  width: number;
  /** 高（像素）。 */
  height: number;
  /** 帧率（如 29.97）。 */
  fps: number;
  /** 画幅（9:16 / 16:9 …，由宽高推断）。 */
  aspect: string;
  /** 有没有音轨（决定要不要提醒模型「参考片有解说/音乐」）。 */
  hasAudio: boolean;
  /** 视频编码（h264 / hevc …），写进提示词便于模型判断画质。 */
  codec: string;
  /** 是否有旋转元数据（竖屏手机视频常见）。 */
  rotated: boolean;
  /** 原始 ffprobe JSON（只给日志用，不进提示词）。 */
  raw?: unknown;
}

/** 抽帧命令的参数。 */
export interface ContactSheetOptions {
  /** 视频时长（秒）；均匀采样要按它算 fps。必填 —— 从 parseProbeOutput 拿到。 */
  durationS: number;
  /** 每格宽度，默认 360。 */
  tileWidth?: number;
  /** JPEG 质量（2–31），默认 3。 */
  jpegQuality?: number;
  /** 场景帧少于这个数就回退均匀采样，默认 4。 */
  minSceneFrames?: number;
  /** 场景切换阈值，默认 0.3。 */
  sceneThreshold?: number;
  /** 是否叠左上角时间戳，默认 true。 */
  drawTimestamps?: boolean;
}

/**
 * 构造 `-vf` 参数：先 shellQuote 整条滤镜串，再把**只属于 ffmpeg 表达式**的单引号包一层。
 *
 * 为什么需要这层：`select='gt(scene,0.3)'` 里的单引号是 ffmpeg 表达式语法（保护逗号），
 * 不是 shell 的。直接 shellQuote 会变成 `'select='\''gt(scene,0.3)'\''…'`，
 * shell 去掉外层引号后交给 ffmpeg 的是一坨带 \' 的碎片，滤镜解析直接报错。
 * 所以：先算出「ffmpeg 看到的完整滤镜串」，再整体 shellQuote 一次。
 */
export function quoteFilter(filter: string): string {
  return shellQuote(filter);
}

/**
 * `ffprobe` 命令：一次拿全 时长 / 宽高 / fps / 音轨。
 *
 * 用 `-print_format json -show_format -show_streams`（用户指定的形状）：
 * 比连续查询多个 `-show_entries` 少一次进程启动，也便于单测用固定 JSON 断言。
*/
export function buildProbeCommand(videoPath: string): string {
  return ['ffprobe', '-v quiet', '-print_format json', '-show_format', '-show_streams', shellQuote(videoPath)].join(
    ' ',
  );
}

/**
 * 解析 ffprobe 的 JSON 输出。
 *
 * 宽容：JSON 坏、没有视频流、duration 缺失都返回 null（调用方按「参考视频读不了」处理），
 * 不抛异常 —— 这个函数在任务主路径上，抛错会把一条本来能降级的任务打成失败。
 *
 * 旋转：手机竖拍常见 `side_data_list[].rotation = -90`，此时 ffmpeg 会自动转正，
 * 所以**显示宽高是交换的**。不交换会让画幅推断成 16:9（实测常见错误）。
 */
export function parseProbeOutput(stdout: string): VideoMeta | null {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!json || typeof json !== 'object') return null;
  const root = json as { streams?: unknown; format?: unknown };
  const streams = Array.isArray(root.streams) ? root.streams : [];
  const video = streams.find(
    (s): s is Record<string, unknown> =>
      Boolean(s) && typeof s === 'object' && (s as Record<string, unknown>).codec_type === 'video',
  );
  if (!video) return null;

  const width = toNumber(video.width);
  const height = toNumber(video.height);
  if (width === null || height === null || width <= 0 || height <= 0) return null;

  const format = (root.format ?? {}) as Record<string, unknown>;
  // 时长优先取 format（容器总长），其次视频流自己的 duration
  const durationS = toNumber(format.duration) ?? toNumber(video.duration);
  if (durationS === null || durationS <= 0) return null;

  const fps = parseFpsText(video.avg_frame_rate) ?? parseFpsText(video.r_frame_rate) ?? 30;
  const hasAudio = streams.some(
    (s) => Boolean(s) && typeof s === 'object' && (s as Record<string, unknown>).codec_type === 'audio',
  );
  const codec = typeof video.codec_name === 'string' ? video.codec_name : 'unknown';

  const rotation = readRotation(video);
  const rotated = rotation !== 0;
  // 90 / 270 度旋转：显示宽高互换
  const swap = Math.abs(rotation) % 180 === 90;
  const dispW = swap ? height : width;
  const dispH = swap ? width : height;

  return {
    durationS: round2(durationS),
    width: dispW,
    height: dispH,
    fps,
    aspect: inferAspectName(dispW, dispH),
    hasAudio,
    codec,
    rotated,
    raw: json,
  };
}

/**
 * scene 扫描命令：只算切点时间，不出图。
 *
 * `select='gt(scene,0.3)'` + `metadata=mode=print:file=-` 把每帧的 `pts_time` 打到 stdout，
 * 一行一个切点。调用方用 parseSceneTimestamps 解析，得到「第几秒切」——
 * 这些数字**直接作为分镜起止秒的参考**（报告 3.7 第 7 条：不许模型自己编时间）。
 *
 * 为什么单独一条命令（而不是和拼图合并）：拼图那条要根据这里的**结果**选滤镜
 * （≥4 帧走场景帧，不足走均匀采样），必须先后两步。
 */
export function buildSceneScanCommand(videoPath: string, opts: { sceneThreshold?: number } = {}): string {
  const threshold = clampThreshold(opts.sceneThreshold);
  const filter = `select='gt(scene,${threshold})',metadata=mode=print:file=-`;
  return [
    'ffmpeg -hide_banner -nostdin',
    `-i ${shellQuote(videoPath)}`,
    '-map 0:v:0 -an',
    `-vf ${quoteFilter(filter)}`,
    '-f null -',
  ].join(' ');
}

/** 从 scene 扫描的 stdout 里取切点秒数（去重、升序、忽略坏行）。 */
export function parseSceneTimestamps(stdout: string): number[] {
  const out: number[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /pts_time:([0-9]+(?:\.[0-9]+)?)/.exec(line);
    if (!m) continue;
    const t = Number(m[1]);
    if (!Number.isFinite(t) || t <= 0) continue; // 0 秒不是「切换」，是片头
    if (!out.some((v) => Math.abs(v - t) < 0.05)) out.push(round2(t));
  }
  return out.sort((a, b) => a - b);
}

/**
 * Contact Sheet 命令：**一张** 3×3 拼图，左上角叠时间戳。
 *
 * 采样策略（用户要求）：
 *   - 场景帧 ≥ minSceneFrames（4）→ `select='gt(scene,0.3)'` 抽关键切换帧（最能代表风格）；
 *   - 不足 → 回退均匀采样 `fps=9/duration`（每 1/9 处一张），保证一定有 9 格。
 *
 * 为什么「不足」必须在 shell 里判：同一条命令里没法用 ffmpeg 条件分支，
 * 所以先用 scene 扫描的输出去数（见 buildSceneScanCommand）。
 * 这一步用 grep 数 pts_time，不解析数字 —— 数帧比解析更不容易被格式差异搞坏。
 *
 * 实测评注（ffmpeg 8.1.1）：
 *   - 纯色块造的 5 场景测试片，阈值 0.3 只检出 1 帧 → 正好走到回退分支；
 *   - `tile=3x3` 在只有 2 帧时**仍然输出完整 1080×1920 网格、剩下格子是黑的，且不报错**，
 *     所以「是否够帧」绝不能用输出图是否存在来判断，必须先数（这条是本模块最容易被写错的地方）。
 */
export function buildContactSheetCommand(videoPath: string, outPath: string, opts: ContactSheetOptions): string {
  const tileWidth = Math.max(96, Math.round(opts.tileWidth ?? SHEET_TILE_WIDTH));
  const q = clampQuality(opts.jpegQuality);
  const threshold = clampThreshold(opts.sceneThreshold);
  const minFrames = Math.max(1, Math.round(opts.minSceneFrames ?? MIN_SCENE_FRAMES));
  const durationS = opts.durationS > 0 && Number.isFinite(opts.durationS) ? opts.durationS : 0;
  const drawTimestamps = opts.drawTimestamps ?? true;

  // 均匀采样：9 帧铺满整条视频（首帧在 0，最后一帧接近结尾）
  // fps 用分数形式避免浮点误差：9/duration
  const uniformFps = durationS > 0 ? `${SHEET_CELLS}/${round2(durationS)}` : `${SHEET_CELLS}/1`;

  return [
    'set -eu',
    // LC_ALL=C：ffmpeg 的日志与数值格式不受 locale 影响（时间戳 pts 用 . 分隔）
    'export LC_ALL=C',
    `in=${shellQuote(videoPath)}`,
    `out=${shellQuote(outPath)}`,
    'tmp=$(mktemp -d)',
    "trap 'rm -rf \"$tmp\"' EXIT",
    '',
    '# 1) 先数场景切换帧（只解码、不出图）',
    `ffmpeg -hide_banner -nostdin -i "$in" -map 0:v:0 -an -vf ${quoteFilter(
      `select='gt(scene,${threshold})',metadata=mode=print:file=-`,
    )} -f null - > "$tmp/scene.txt" 2>/dev/null || true`,
    'sceneFrames=0',
    'if [ -s "$tmp/scene.txt" ]; then sceneFrames=$(grep -c pts_time "$tmp/scene.txt" || true); fi',
    '',
    '# 2) 选采样滤镜：场景帧够就用关键帧，不足回退均匀采样',
    `if [ "$sceneFrames" -ge ${minFrames} ]; then sampleFilter=${quoteFilter(`select='gt(scene,${threshold})'`)}; else sampleFilter=${quoteFilter(
      `fps=${uniformFps}`,
    )}; fi`,
    '',
    // 3) 时间戳靠 fc-match 探字体；探不到就不叠（不能因为字体把整条命令搞失败）
    timestampFilterSnippet(tileWidth, drawTimestamps),
    '',
    '# 4) 缩放 + 时间戳 + 拼 3×3；整条 ffmpeg 写在一行，避免续行格式被 shell 吃掉',
    'mjpeg() {',
    '  ffmpeg -hide_banner -nostdin -y -i "$in" -map 0:v:0 -an \\',
    `    -vf "$1,scale=${tileWidth}:-2$2,pad=iw:ih:0:0,tile=${SHEET_GRID}x${SHEET_GRID}:padding=0" \\`,
    `    -frames:v 1 -q:v ${q} -update 1 "$out"`,
    '}',
    '# 先带时间戳（模型要读每格是哪一秒）；drawtext 任何环节出错就退回不带时间戳，绝不让拼图整体失败',
    'if ! mjpeg "$sampleFilter" "$timestampFilter" 2>"$tmp/sheet.err" && [ -n "$timestampFilter" ]; then',
    '  echo "drawtext 失败，退回不带时间戳的拼图" >&2',
    '  mjpeg "$sampleFilter" ""',
    'fi',
    'test -s "$out"',
  ].join('\n');
}

/**
 * 时间戳滤镜片段：探字体 → 有就叠 drawtext，没有就不叠。
 *
 * 探测顺序（沙箱镜像已装 fonts-noto-cjk，见 sandbox/Dockerfile）：
 *   1. 依次试几个常见路径（Debian 的 Noto CJK 实际落在 /usr/share/fonts/opentype/noto/）；
 *   2. 都没命中再问 fontconfig（`fc-match`）。
 * 两条都失败就**跳过时间戳**，绝不让字体问题把整条命令搞失败 —— 没有时间戳的拼图仍然能用。
 *
 * 转义层次（本模块最容易写错的地方，已本机实测）：
 *   - filter 串里写 `text='%{pts\:hms}'` 是 ffmpeg 表达式语法：`\:` 转义冒号。
 *   - 整条 filter 由 shell 双引号包住，所以 `\` 要写成 `\\`，到 ffmpeg 手里才是 1 个。
 *   - 字号 **必须 ≥ 22**：实测 14px 时时间戳糊成方块状噪点，模型读不出时间。
 */
function timestampFilterSnippet(tileWidth: number, enabled: boolean): string {
  if (!enabled) {
    return ['# 时间戳：已按参数关闭', 'timestampFilter=""'].join('\n');
  }
  const fontSize = Math.max(22, Math.round(tileWidth * (TIMESTAMP_FONT_SIZE / SHEET_TILE_WIDTH)));
  const inset = Math.max(4, Math.round(tileWidth * (TIMESTAMP_INSET_PX / SHEET_TILE_WIDTH)));
  return [
    '# 3) 时间戳：找中文字体；找不到就不叠（拼图本身仍然可用）',
    'fontFile=""',
    'for f in /usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc \\',
    '         /usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf \\',
    '         /usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc \\',
    '         /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf; do',
    '  if [ -f "$f" ]; then fontFile="$f"; break; fi',
    'done',
    'if [ -z "$fontFile" ] && command -v fc-match >/dev/null 2>&1; then',
    '  fontFile=$(fc-match -f "%{file}" "Noto Sans CJK SC" 2>/dev/null || true)',
    'fi',
    'timestampFilter=""',
    'if [ -n "$fontFile" ] && [ -f "$fontFile" ]; then',
    `  timestampFilter=",drawtext=fontfile=$fontFile:text='%{pts\\\\:hms}':x=${inset}:y=${inset}:fontsize=${fontSize}:fontcolor=0xFFE14D:box=1:boxcolor=black@0.6:boxborderw=4"`,
    'fi',
  ].join('\n');
}

/**
 * 给多模态模型的提示词：ffprobe 数字 + 1 张 contact sheet。
 *
 * 写法上刻意「先给数字，再让它看图」：
 *   - 数字（时长 / 分辨率 / fps / 切点数）**由 ffprobe 算**，模型只能引用、不能改；
 *   - 模型只负责语义（这一镜是标题卡还是数据图、文字怎么进、色板是什么角色）；
 *   - 明确要求「只输出 JSON」，且给一条反面清单（不许自己编时间、不许翻译原文）。
 */
export function buildVideoStylePrompt(meta: VideoMeta, opts: { sheetPath?: string; sceneCuts?: number[] } = {}): string {
  const cuts = opts.sceneCuts ?? [];
  const cutList = cuts.length > 0
    ? cuts.slice(0, 24).map((t) => t.toFixed(2)).join(', ')
    : '（未检出明显切换）';
  const sheet = opts.sheetPath ?? '/workspace/dist/style-sheet.jpg';

  return [
    '你要把下面这段**参考视频**的风格写成一份结构化的「风格单」，供后续用代码复刻同款视频。',
    '你只会看到一张 3×3 的拼图（9 个采样帧，每格左上角是时间戳 mm:ss.mmm），不是视频本身。',
    '',
    '## 先用这些**已经测好**的数字（不要改，也不要自己推算）',
    `- 时长：${meta.durationS} 秒`,
    `- 分辨率：${meta.width}×${meta.height}（画幅 ${meta.aspect}）`,
    `- 帧率：${meta.fps} fps`,
    `- 编码：${meta.codec}${meta.hasAudio ? '，**有音轨**（可能有解说 / 音乐，节奏可能跟节拍）' : '，无音轨'}`,
    `- 检测到的镜头切换点（秒）：${cutList}`,
    `- 拼图文件：${sheet}（先用 view_image 打开它，再回答）`,
    '',
    '## 看图时按顺序判断',
    '1. **节奏**：9 格之间画面变化大不大？平均一镜多少秒（用上面切换点与时长算）？',
    '2. **色板**：主背景色、正文色、强调色各是什么（给十六进制，别写「蓝色」这种词）。',
    '3. **排版气质**：字体（衬线 / 无衬线 / 手写体）、大小写、粗细、字距、文字放在哪。',
    '4. **每一镜**：画面布局是什么、里面有什么元素、上面写的是什么字（**原样抄**，不要翻译）、',
    '   文字怎么进场的（淡入 / 上滑 / 缩放弹出 / 打字机 / 遮罩揭开 / 无）。',
    '5. **转场**：镜与镜之间是硬切还是淡入淡出 / 推拉 / 缩放 / 擦除。',
    '',
    '## 输出格式（**只输出一个 JSON 对象**，不要解释、不要 Markdown 正文）',
    '```jsonc',
    '{',
    '  "durationS": 21.5,                    // 用上面给的时长',
    '  "width": 1080, "height": 1920,        // 用上面给的分辨率',
    '  "fps": 30,',
    '  "aspect": "9:16",',
    '  "palette": [                          // 1–6 个，主色在前',
    '    { "hex": "#F4EBDD", "role": "bg" },',
    '    { "hex": "#1B1B1F", "role": "text" },',
    '    { "hex": "#E2542C", "role": "accent" }',
    '  ],',
    '  "typography": "无衬线粗体，全大写，字距偏大，文字居中偏下",',
    '  "pacing": "fast",                      // very-fast / fast / medium / slow',
    '  "transition": "cut",                   // cut / fade / slide / zoom / wipe / mixed / other',
    '  "scenes": [',
    '    {',
    '      "id": "1",',
    '      "startS": 0, "endS": 2.1,',
    '      "layout": "title-card",            // title-card / text-only / image-full / image-split /',
    '                                          // stat-number / list-bullets / comparison / chart / capture-ui / other',
    '      "elements": ["居中的大标题", "下方一行小字"],',
    '      "text": ["FREE TOOLS"],            // 原样抄，不要翻译',
    '      "textMotion": ["标题缩放弹出，副标题延迟 4 帧淡入"],',
    '      "transitionOut": "cut"',
    '    }',
    '  ]',
    '}',
    '```',
    '',
    '## 硬性要求',
    `- scenes 要有 **${Math.max(1, Math.min(9, Math.round(cuts.length + 1 || 3)))} 个左右**（按上面的切换点数推），startS/endS 必须用切换点与时长，`,
    '  **不要自己编时间**，也不要把每一格拼图的时间戳直接抄成切点（拼图是采样，不是切点）。',
    '- 色值必须是 6 位十六进制；认不出就按画面里最显眼的颜色估一个，不要留空。',
    '- 文字原样抄写（中文就写中文），认不清的写成 "[文字不清]" 而不是猜。',
    '- 只输出 JSON；不要用 "```" 以外的说明文字，不要输出多份方案。',
  ].join('\n');
}

/** 估算 sheet 尺寸（宽高），单测断言「3×3 的 360px 格 → 1080 宽」用。 */
export function sheetSize(width: number, height: number, tileWidth = SHEET_TILE_WIDTH): { width: number; height: number } {
  const cellH = Math.round((tileWidth * height) / width / 2) * 2 || 2;
  return { width: tileWidth * SHEET_GRID, height: cellH * SHEET_GRID };
}

/** 宽容取数：数字 / "7.6" / null。 */
function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** 帧率文本 "30/1" / "30000/1001" → 数字。 */
function parseFpsText(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? round2(value) : null;
  if (typeof value !== 'string') return null;
  const fraction = /^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(value.trim());
  if (fraction) {
    const den = Number(fraction[2]);
    if (den > 0) {
      const fps = Number(fraction[1]) / den;
      return Number.isFinite(fps) && fps > 0 ? round2(fps) : null;
    }
    return null;
  }
  const n = Number(value.trim());
  return Number.isFinite(n) && n > 0 ? round2(n) : null;
}

/** 读旋转：`side_data_list[].rotation`（新版）或 tags.rotate（老版）。 */
function readRotation(video: Record<string, unknown>): number {
  const sideData = video.side_data_list;
  if (Array.isArray(sideData)) {
    for (const item of sideData) {
      if (!item || typeof item !== 'object') continue;
      const r = toNumber((item as Record<string, unknown>).rotation);
      if (r !== null) return r;
    }
  }
  const tags = video.tags;
  if (tags && typeof tags === 'object') {
    const r = toNumber((tags as Record<string, unknown>).rotate);
    if (r !== null) return r;
  }
  return 0;
}

/** 画幅名（找最接近的常见比例；太怪就用「宽:高」）。 */
function inferAspectName(width: number, height: number): string {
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

function clampThreshold(value: number | undefined): number {
  const n = value ?? SCENE_THRESHOLD;
  if (!Number.isFinite(n)) return SCENE_THRESHOLD;
  return Math.min(0.9, Math.max(0.05, n));
}

function clampQuality(value: number | undefined): number {
  const n = value ?? SHEET_JPEG_Q;
  if (!Number.isFinite(n)) return SHEET_JPEG_Q;
  return Math.min(31, Math.max(2, Math.round(n)));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
