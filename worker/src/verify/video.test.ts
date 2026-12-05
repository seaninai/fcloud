import { describe, expect, it, vi } from 'vitest';
import type { Sandbox } from '@fcloud/shared';
import { BLANK_STDDEV_LIMIT, runVideoVerify, STATIC_MEAN_DIFF_LIMIT, VIDEO_SAMPLE_POINTS, videoFrameChecks } from './video.js';

const detailedFrame = [7, 3, 5] as const;
const identical = Array.from({ length: 6 }, () => [0, 0, 0] as const);
const allDetailed = VIDEO_SAMPLE_POINTS.map((percent) => ({ percent, deviation: detailedFrame }));

describe('视频抽帧阈值', () => {
  it.each([35, 65])('中段 %i%% 帧的三个平面都不超过阈值时指出失败时点', (percent) => {
    const samples = allDetailed.map((sample) => sample.percent === percent
      ? { percent: sample.percent, deviation: [BLANK_STDDEV_LIMIT, 0, 0] as const }
      : sample);
    const [blank] = videoFrameChecks(samples, identical);
    expect(blank).toMatchObject({ name: 'verify.video.blank', ok: false });
    expect(blank?.detail).toContain(`${percent}%`);
    expect(blank?.detail).toContain('接近纯色');
  });

  it.each([[10], [90], [10, 90]].map((points) => ({ points })))('首尾 $points 处全黑，仅记说明且动画通过', ({ points }) => {
    const samples = allDetailed.map((sample) => points.includes(sample.percent)
      ? { percent: sample.percent, deviation: [0, 0, 0] as const }
      : sample);
    const motion = Array.from({ length: 6 }, () => [8, 3, 5] as const);
    const [blank, still] = videoFrameChecks(samples, motion);
    expect(blank).toMatchObject({ name: 'verify.video.blank', ok: true });
    expect(still).toMatchObject({ name: 'verify.video.static', ok: true });
    expect(blank?.detail).toContain(`${points.map((point) => `${point}%`).join('、')} 处接近纯色`);
  });

  it('四帧全为纯色时，仍失败并指出四个采样点', () => {
    const samples = allDetailed.map((sample) => ({ ...sample, deviation: [0, 0, 0] as const }));
    const [blank] = videoFrameChecks(samples, identical);
    expect(blank?.ok).toBe(false);
    expect(blank?.detail).toContain('10%、35%、65%、90%');
  });

  it('低亮度或等亮度画面仍可通过，只要有明暗或颜色细节', () => {
    const samples = allDetailed.map((sample) => ({ ...sample, deviation: [0.1, BLANK_STDDEV_LIMIT + 0.1, 0.2] as const }));
    const [blank] = videoFrameChecks(samples, identical);
    expect(blank?.ok).toBe(true);
  });

  it('所有帧对只有轻微差异即判静止', () => {
    const differences = Array.from({ length: 6 }, () => [STATIC_MEAN_DIFF_LIMIT, 0, 0] as const);
    const [blank, still] = videoFrameChecks(allDetailed, differences);
    expect(blank?.ok).toBe(true);
    expect(still).toMatchObject({ name: 'verify.video.static', ok: false });
    expect(still?.detail).toContain('动画或镜头变化');
  });

  it('任意一对有可见变化即通过静止检查，也考虑色度', () => {
    const [blank, still] = videoFrameChecks(allDetailed, [...identical.slice(0, -1), [0, 0, STATIC_MEAN_DIFF_LIMIT + 0.01]]);
    expect(blank?.ok).toBe(true);
    expect(still?.ok).toBe(true);
  });
});

describe('视频验收兜底', () => {
  const result = (exitCode: number, stdout = '') => ({ exitCode, stdout, stderr: '', durationMs: 1 });

  it('抽帧工具故障时不冒充视频已通过抽帧验收', async () => {
    const exec = vi.fn<Sandbox['exec']>()
      .mockResolvedValueOnce(result(0, '{"streams":[{"duration":"2"}]}'))
      .mockResolvedValueOnce(result(127));
    const onProgress = vi.fn();
    const report = await runVideoVerify({ sandbox: { exec } as unknown as Sandbox, file: '空格 $5.mp4', onProgress });
    expect(report.infra).toBe(true);
    expect(report.checks).toEqual([expect.objectContaining({ name: 'verify.infra', ok: false })]);
    expect(onProgress).toHaveBeenCalledTimes(1);
    for (const [command, options] of exec.mock.calls) {
      expect(command).not.toContain('空格 $5.mp4');
      expect(options?.env?.FCLOUD_VIDEO_FILE).toBe('/workspace/dist/空格 $5.mp4');
    }
  });

  it('容器里只有音轨时判为媒体不合格', async () => {
    const exec = vi.fn<Sandbox['exec']>().mockResolvedValueOnce(result(0, '{"streams":[],"format":{"duration":"2"}}'));
    const report = await runVideoVerify({ sandbox: { exec } as unknown as Sandbox, file: 'out.mp4' });
    expect(report.ok).toBe(false);
    expect(report.checks[0]?.detail).toContain('没有视频画面');
    expect(exec).toHaveBeenCalledTimes(1);
  });
});
