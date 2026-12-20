// 3.29.0：参考视频预处理 —— 让 agent 真正「看到」用户上传的参考视频。
//
// 以前用户上传 .mp4 让 fcloud「按这个视频风格做」时：
//   1. hasImageUpload() 只认图片，不认视频 → view_image 工具根本没挂给模型；
//   2. 模型自己跑 ffmpeg 抽帧到 /tmp/ref，结果既没工具又不在允许目录，只能原地发呆几分钟后盲画。
//
// 现在放好上传文件后，在沙箱里用 #126 的纯 ffmpeg 引擎自动：
//   1. ffprobe 读取精确元数据（时长、显示宽高、画幅、fps、音轨）；
//   2. 生成一张 3×3 带时间戳的分镜拼图到 /workspace/.fcloud/ref-videos/ref-<n>-sheet.jpg；
//   3. 开放 view_image 工具，并把精确元数据 + 拼图路径注入任务提示词，要求第一步先看图再动工。
//
// 全部是增强项：ffmpeg 缺失 / 视频损坏 / 超时 → 只记告警，任务照常跑。
import type { Sandbox } from '@fcloud/shared';
import type { StagedUpload } from '../queue/stage-uploads.js';
import {
  buildContactSheetCommand,
  buildProbeCommand,
  parseProbeOutput,
  type VideoMeta,
} from './extractor.js';

export const REF_VIDEOS_DIR = '/workspace/.fcloud/ref-videos';
export const REF_VIDEOS_REL_DIR = '.fcloud/ref-videos';
/** 最多预处理几个参考视频（每个几秒到十几秒）。 */
export const REF_VIDEO_MAX_FILES = 2;

const VIDEO_EXT_RE = /\.(mp4|mov|webm|mkv|m4v)$/i;

export interface ReferenceVideoPrep {
  /** 原上传视频在沙箱里的相对路径（相对 /workspace）。 */
  path: string;
  /** 原文件名。 */
  name: string;
  /** ffprobe 读出来的精确元数据。 */
  meta: VideoMeta;
  /** 3×3 分镜拼图相对路径（相对 /workspace），可直接传给 view_image；失败为 null。 */
  sheetPath: string | null;
}

export function isReferenceVideoUpload(file: Pick<StagedUpload, 'name' | 'contentType'>): boolean {
  return file.contentType.toLowerCase().startsWith('video/') || VIDEO_EXT_RE.test(file.name);
}

export function hasReferenceVideoSheets(refs: readonly ReferenceVideoPrep[]): boolean {
  return refs.some((r) => r.sheetPath !== null);
}

/** 对用户上传的参考视频执行 ffprobe + 3×3 分镜拼图提取。失败只告警，不抛错。 */
export async function prepareReferenceVideos(opts: {
  sandbox: Pick<Sandbox, 'exec'>;
  staged: StagedUpload[];
  warn: (message: string) => void;
}): Promise<ReferenceVideoPrep[]> {
  const candidates = opts.staged.filter(isReferenceVideoUpload).slice(0, REF_VIDEO_MAX_FILES);
  if (!candidates.length) return [];

  await opts.sandbox.exec(`mkdir -p ${REF_VIDEOS_DIR}`, { timeoutMs: 10_000 }).catch(() => undefined);

  const out: ReferenceVideoPrep[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const file = candidates[i]!;
    const absVideo = `/workspace/${file.path}`;
    try {
      const probe = await opts.sandbox.exec(buildProbeCommand(absVideo), { timeoutMs: 30_000 });
      if (probe.exitCode !== 0) {
        opts.warn(`参考视频 ffprobe 失败 ${file.name}（exit ${probe.exitCode}）：${(probe.stderr || probe.stdout).slice(0, 200)}`);
        continue;
      }
      const meta = parseProbeOutput(probe.stdout);
      if (!meta) {
        opts.warn(`参考视频元数据解析失败 ${file.name}`);
        continue;
      }

      const relSheet = `${REF_VIDEOS_REL_DIR}/ref-${i + 1}-sheet.jpg`;
      const absSheet = `/workspace/${relSheet}`;
      const sheetRes = await opts.sandbox.exec(
        buildContactSheetCommand(absVideo, absSheet, { durationS: meta.durationS }),
        { timeoutMs: 90_000 },
      );
      if (sheetRes.exitCode !== 0) {
        opts.warn(`参考视频 3×3 拼图生成失败 ${file.name}（exit ${sheetRes.exitCode}）：${(sheetRes.stderr || sheetRes.stdout).slice(0, 200)}`);
        out.push({ path: file.path, name: file.name, meta, sheetPath: null });
        continue;
      }

      out.push({ path: file.path, name: file.name, meta, sheetPath: relSheet });
    } catch (e) {
      opts.warn(`参考视频预处理异常 ${file.name}：${(e as Error).message}`);
    }
  }
  return out;
}

/** 追加在任务提示词末尾的参考视频风格说明。 */
export function referenceVideoPromptSection(refs: readonly ReferenceVideoPrep[]): string {
  if (!refs.length) return '';
  const blocks = refs.map((r, idx) => {
    const m = r.meta;
    const lines = [
      `### 参考视频 ${idx + 1}：${r.name}（${r.path}）`,
      `- 精确规格（ffprobe 实测，复刻时优先遵循）：时长 **${m.durationS} 秒**，分辨率 **${m.width}×${m.height}**（画幅 **${m.aspect}**），帧率 **${m.fps} fps**，${m.hasAudio ? '有音轨' : '无音轨'}。`,
    ];
    if (r.sheetPath) {
      lines.push(`- 3×3 带时间戳分镜拼图已就绪：**\`${r.sheetPath}\`**`);
    }
    return lines.join('\n');
  });

  const hasSheet = hasReferenceVideoSheets(refs);
  return [
    '',
    '## 参考视频（已预处理）',
    ...blocks,
    '',
    ...(hasSheet
      ? [
          '**必须遵守的复刻流程**：',
          '1. **第一步先调用 `view_image` 打开上面的 3×3 分镜拼图**（不要自己再跑 ffmpeg 抽帧浪费时间）。',
          '2. 从拼图里直接读出参考视频的真实背景色、主色/强调色、字体排版、画面布局、转场节奏与镜头密度，再据此写代码。',
          '3. 输出画幅（宽×高）和视觉风格**以参考视频拼图为准**——如果上面的任务描述里出现与拼图冲突的风格词（例如描述写了深色但参考视频是浅色），一律以拼图为准。',
          '4. **纯 CPU 渲染提速规则（重要）**：除非用户明确要求更长时长或更高帧率，输出视频**默认使用 `24 fps`、总时长控制在 `15–25 秒`**（约 360–600 帧，把精华浓缩成 4–6 幕），不要照搬超过 30 秒的原片时长或 30/60 fps，以保证流畅同时大幅缩短渲染耗时。',
          '5. **避免黑屏误杀验收**：场景切换不要使用整屏纯黑遮罩（保持底色光带常驻或用平滑叠化），片尾淡出只留最后 ≤ 0.8 秒。',
        ]
      : ['参考视频拼图未能生成，可结合上方精确规格（画幅、时长、帧率）按需求制作。']),
  ].join('\n');
}
