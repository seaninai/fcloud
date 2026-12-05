import { posix } from 'node:path';
import type { Sandbox } from '@fcloud/shared';
import { resolveWorkspacePath } from '../sandbox/paths.js';
import type { VerifyProgress } from './browser.js';
import { checksForMedia, infraFailureReport, summarize } from './report.js';
import type { BrowserVerifyReport, MediaReport, VerifyCheck } from './report.js';

export const VIDEO_SAMPLE_POINTS = [10, 35, 65, 90] as const;
/** 8 位 YUV 平面像素值的标准差和平均绝对差。 */
export const BLANK_STDDEV_LIMIT = 2;
export const STATIC_MEAN_DIFF_LIMIT = 0.4;

type Planes = readonly [number, number, number];
type SamplePoint = typeof VIDEO_SAMPLE_POINTS[number];
interface FrameSample { percent: SamplePoint; deviation: Planes }

// 路径通过 env 传入；引号、空格和 shell 元字符都只作为文件名处理。
const PROBE = String.raw`
rm -f -- "$FCLOUD_VIDEO_POSTER" || exit 43
if command -v ffprobe >/dev/null 2>&1; then
  exec ffprobe -v error -select_streams v:0 -show_entries stream=duration:format=duration -of json "$FCLOUD_VIDEO_FILE"
fi
if ! command -v ffmpeg >/dev/null 2>&1; then exit 127; fi
LC_ALL=C ffmpeg -hide_banner -i "$FCLOUD_VIDEO_FILE" 2>&1 || true
`;

// 输入侧 seek 避免为每个采样点重解码整段视频。FFV1 临时帧保留缩放后的
// YUV 像素，JPEG 的压缩误差不会影响比较。Worker 只读取 ffmpeg 算出的统计值。
const SAMPLE_AND_TILE = String.raw`
set -eu
export LC_ALL=C
command -v ffmpeg >/dev/null 2>&1 || exit 127
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
run_ffmpeg() {
  ffmpeg -hide_banner -nostdin -nostats -y -filter_threads 1 -filter_complex_threads 1 "$@"
}
scale='scale=360:max(2\,trunc(180/dar)*2),setsar=1,format=yuv444p'
extract_frame() {
  filter="$1"
  shift
  run_ffmpeg -loglevel info -xerror -threads 1 "$@" -i "$FCLOUD_VIDEO_FILE" -map 0:v:0 -an \
    -vf "$filter,showinfo" -frames:v 1 -c:v ffv1 -threads 1 "frame-$percent.mkv" 2>sample.log
}
sample_error() {
  printf 'sample-error %s\n' "$percent"
  exit 42
}
for percent in $FCLOUD_VIDEO_POINTS; do
  at=$(awk -v duration="$FCLOUD_VIDEO_DURATION" -v percent="$percent" 'BEGIN { printf "%.9f", duration * percent / 100 }')
  extract_frame "$scale" -ss "$at" || sample_error
  # 时长含末帧的显示时间，末帧时间戳可能早于抽帧点。只有 seek 未解出帧时才回看一秒。
  if ! grep -q 'stdev:\[' sample.log; then
    before=$(awk -v at="$at" 'BEGIN { printf "%.9f", (at > 1 ? at - 1 : 0) }')
    extract_frame "$scale,reverse" -ss "$before" -t 1.05 || sample_error
  fi
  if ! awk -v p="$percent" '/stdev:\[/ {
    sub(/^.*stdev:\[/, ""); sub(/\].*$/, ""); print "sample", p, $0; found=1; exit
  } END { if (!found) exit 1 }' sample.log; then
    sample_error
  fi
done

for a in $FCLOUD_VIDEO_POINTS; do
  for b in $FCLOUD_VIDEO_POINTS; do
    if [ "$a" -ge "$b" ]; then continue; fi
    run_ffmpeg -loglevel error -threads 1 -i "frame-$a.mkv" -threads 1 -i "frame-$b.mkv" \
      -filter_complex 'blend=all_mode=difference,signalstats,metadata=mode=print:file=-' \
      -frames:v 1 -f null - | awk -F= '
        /^lavfi.signalstats.YAVG=/ { y=$2 }
        /^lavfi.signalstats.UAVG=/ { u=$2 }
        /^lavfi.signalstats.VAVG=/ { v=$2 }
        END { if (y == "" || u == "" || v == "") exit 1; print "difference", y, u, v }'
  done
done

run_ffmpeg -loglevel error -threads 1 -i frame-10.mkv -threads 1 -i frame-35.mkv \
  -threads 1 -i frame-65.mkv -threads 1 -i frame-90.mkv \
  -filter_complex 'xstack=inputs=4:layout=0_0|w0_0|0_h0|w0_h0' \
  -frames:v 1 -q:v 3 -threads 1 -update 1 poster.jpg
test -s poster.jpg
mv -- poster.jpg "$FCLOUD_VIDEO_POSTER"
`;

export function videoFrameChecks(samples: readonly FrameSample[], differences: readonly Planes[]): VerifyCheck[] {
  const blank = samples.filter(({ deviation }) => Math.max(...deviation) <= BLANK_STDDEV_LIMIT);
  const allBlank = blank.length === VIDEO_SAMPLE_POINTS.length;
  const failed = allBlank ? blank : blank.filter(({ percent }) => percent === 35 || percent === 65);
  const edges = blank.filter(({ percent }) => percent === 10 || percent === 90);
  const blankDetail = failed.length > 0
    ? `视频在 ${failed.map(({ percent }) => `${percent}%`).join('、')} 处接近纯色，请补充画面内容后重新渲染视频`
    : '视频中段抽查画面有清晰内容';
  const edgeNote = !allBlank && edges.length > 0
    ? `。首尾抽查中 ${edges.map(({ percent }) => `${percent}%`).join('、')} 处接近纯色，允许淡入或淡出`
    : '';
  const isStatic = differences.every((difference) => Math.max(...difference) <= STATIC_MEAN_DIFF_LIMIT);
  return [
    {
      name: 'verify.video.blank',
      ok: failed.length === 0,
      detail: blank.length === 0 ? '四个抽查时点都有清晰的画面内容' : `${blankDetail}${edgeNote}`,
    },
    {
      name: 'verify.video.static',
      ok: !isStatic,
      detail: isStatic
        ? '四张抽帧几乎相同，请添加可见的动画或镜头变化后重新渲染视频'
        : '抽查时点之间有可见的画面变化',
    },
  ];
}

function parseMetrics(stdout: string): { samples: FrameSample[]; differences: Planes[] } | null {
  const rows = stdout.trim().split(/\r?\n/).map((row) => row.split(/\s+/));
  const sampleRows = rows.filter(([name]) => name === 'sample');
  const differenceRows = rows.filter(([name]) => name === 'difference');
  const count = VIDEO_SAMPLE_POINTS.length;
  if (sampleRows.length !== count || differenceRows.length !== count * (count - 1) / 2) return null;

  const planes = (values: string[]): Planes | null => {
    const [y, u, v] = values.map(Number);
    return values.length === 3 && y !== undefined && u !== undefined && v !== undefined
      && [y, u, v].every((n) => Number.isFinite(n) && n >= 0 && n <= 255) ? [y, u, v] : null;
  };
  const samples: FrameSample[] = [];
  for (const [index, percent] of VIDEO_SAMPLE_POINTS.entries()) {
    const [, actual, ...values] = sampleRows[index]!;
    const deviation = planes(values);
    if (!deviation || Number(actual) !== percent) return null;
    samples.push({ percent, deviation });
  }
  const differences: Planes[] = [];
  for (const [, ...values] of differenceRows) {
    const difference = planes(values);
    if (!difference) return null;
    differences.push(difference);
  }
  return { samples, differences };
}

function probeMedia(stdout: string): MediaReport {
  let seconds = 0;
  if (stdout.trimStart().startsWith('{')) {
    const probe = JSON.parse(stdout) as { streams?: Array<{ duration?: string }>; format?: { duration?: string } };
    const stream = probe.streams?.[0];
    if (!stream) return { ok: false, detail: 'MP4 里没有视频画面，请重新渲染' };
    seconds = [stream.duration, probe.format?.duration].map(Number).find((n) => Number.isFinite(n) && n > 0) ?? 0;
  } else if (/Stream #.*Video:/i.test(stdout)) {
    const duration = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stdout);
    if (duration) seconds = Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]);
  } else {
    return { ok: false, detail: '视频文件无法解码（可能没有正确封装成 mp4）' };
  }
  return seconds > 0
    ? { ok: true, durationSeconds: seconds }
    : { ok: false, detail: '视频时长为 0，可能是空文件' };
}

export async function runVideoVerify(opts: {
  sandbox: Sandbox;
  file: string;
  artifactDir?: string;
  onProgress?: VerifyProgress;
  timeoutMs?: number;
}): Promise<BrowserVerifyReport> {
  const dir = resolveWorkspacePath(opts.artifactDir ?? '/workspace/dist');
  const file = resolveWorkspacePath(posix.join(dir, opts.file));
  if (!file.startsWith(`${dir}/`)) throw new Error('视频文件不在产物目录内');
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const env = { FCLOUD_VIDEO_FILE: file, FCLOUD_VIDEO_POSTER: posix.join(dir, 'poster.jpg') };

  const finish = (report: BrowserVerifyReport): BrowserVerifyReport => {
    const durationMs = Math.round((Date.now() - started) / report.checks.length);
    for (const check of report.checks) {
      opts.onProgress?.({ name: check.name, summary: check.detail ?? '', ok: check.ok, durationMs });
    }
    return report;
  };
  const failMedia = (detail: string) => {
    const media = { ok: false, detail };
    const checks = checksForMedia(media);
    return finish({ ...summarize(checks), checks, viewports: [], media });
  };

  const probe = await opts.sandbox.exec(PROBE, { cwd: '/workspace', env, timeoutMs });
  if (probe.exitCode === 43) return finish(infraFailureReport('无法清理上次生成的视频封面'));
  if (probe.exitCode === 127 || probe.exitCode < 0) return finish(infraFailureReport('视频验收工具不可用或已超时'));
  if (probe.exitCode !== 0) return failMedia('视频文件无法解码（可能没有正确封装成 mp4）');
  const media = probeMedia(probe.stdout);
  if (!media.ok) return failMedia(media.detail ?? '视频文件无法解码');

  const result = await opts.sandbox.exec(SAMPLE_AND_TILE, {
    cwd: '/workspace',
    timeoutMs,
    env: { ...env, FCLOUD_VIDEO_DURATION: String(media.durationSeconds), FCLOUD_VIDEO_POINTS: VIDEO_SAMPLE_POINTS.join(' ') },
  });
  if (result.exitCode === 42) {
    const percent = /sample-error (\d+)/.exec(result.stdout)?.[1];
    return failMedia(`视频${percent ? `在 ${percent}% 的位置` : ''}无法解码出画面，请重新渲染视频`);
  }
  if (result.exitCode !== 0) return finish(infraFailureReport('抽帧工具未能生成视频封面'));
  const metrics = parseMetrics(result.stdout);
  if (!metrics) return finish(infraFailureReport('无法读取视频抽帧统计'));

  const checks = [...checksForMedia(media), ...videoFrameChecks(metrics.samples, metrics.differences)];
  const { ok, summary } = summarize(checks);
  return finish({
    ok, checks, viewports: [], media,
    summary: ok ? 'FinalCheck 验收通过：视频能正常播放，抽查画面有变化，已生成封面。' : summary,
  });
}
