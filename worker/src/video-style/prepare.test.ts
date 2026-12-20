import { describe, expect, it, vi } from 'vitest';
import {
  hasReferenceVideoSheets,
  isReferenceVideoUpload,
  prepareReferenceVideos,
  referenceVideoPromptSection,
} from './prepare.js';
import type { StagedUpload } from '../queue/stage-uploads.js';

const file = (name: string, contentType = 'video/mp4'): StagedUpload => ({
  path: `.fcloud/uploads/${name}`,
  name,
  size: 1024 * 1024,
  contentType,
});

const PROBE_JSON = JSON.stringify({
  format: { duration: '18.5' },
  streams: [
    { codec_type: 'video', codec_name: 'h264', width: 1080, height: 1920, avg_frame_rate: '30/1' },
    { codec_type: 'audio', codec_name: 'aac' },
  ],
});

describe('video-style/prepare', () => {
  it('isReferenceVideoUpload 识别视频 MIME 与常见扩展名，忽略图片和文档', () => {
    expect(isReferenceVideoUpload(file('ref.mp4', 'video/mp4'))).toBe(true);
    expect(isReferenceVideoUpload(file('clip.MOV', 'application/octet-stream'))).toBe(true);
    expect(isReferenceVideoUpload(file('demo.webm', 'video/webm'))).toBe(true);
    expect(isReferenceVideoUpload(file('cover.png', 'image/png'))).toBe(false);
    expect(isReferenceVideoUpload(file('doc.pdf', 'application/pdf'))).toBe(false);
  });

  it('prepareReferenceVideos 跑 ffprobe + contact sheet 并返回拼图路径', async () => {
    const exec = vi.fn(async (cmd: string) => {
      if (cmd.startsWith('mkdir ')) return { exitCode: 0, stdout: '', stderr: '', durationMs: 5 };
      if (cmd.startsWith('ffprobe ')) return { exitCode: 0, stdout: PROBE_JSON, stderr: '', durationMs: 20 };
      return { exitCode: 0, stdout: '', stderr: '', durationMs: 50 };
    });
    const warn = vi.fn();

    const refs = await prepareReferenceVideos({
      sandbox: { exec },
      staged: [file('cover.png', 'image/png'), file('ref.mp4', 'video/mp4')],
      warn,
    });

    expect(warn).not.toHaveBeenCalled();
    expect(refs).toHaveLength(1);
    expect(refs[0]!.meta.aspect).toBe('9:16');
    expect(refs[0]!.meta.durationS).toBe(18.5);
    expect(refs[0]!.sheetPath).toBe('.fcloud/ref-videos/ref-1-sheet.jpg');
    expect(hasReferenceVideoSheets(refs)).toBe(true);

    const prompt = referenceVideoPromptSection(refs);
    expect(prompt).toContain('.fcloud/ref-videos/ref-1-sheet.jpg');
    expect(prompt).toContain('view_image');
    expect(prompt).toContain('1080×1920');
    expect(prompt).toContain('9:16');
    expect(prompt).toContain('以拼图为准');
    expect(prompt).toContain('24 fps');
    expect(prompt).toContain('15–25 秒');
    expect(prompt).toContain('纯黑遮罩');
  });

  it('contact sheet 失败时保留元数据并降级，不抛错', async () => {
    const exec = vi.fn(async (cmd: string) => {
      if (cmd.startsWith('mkdir ')) return { exitCode: 0, stdout: '', stderr: '', durationMs: 5 };
      if (cmd.startsWith('ffprobe ')) return { exitCode: 0, stdout: PROBE_JSON, stderr: '', durationMs: 20 };
      return { exitCode: 1, stdout: '', stderr: 'ffmpeg error', durationMs: 30 };
    });
    const warn = vi.fn();

    const refs = await prepareReferenceVideos({
      sandbox: { exec },
      staged: [file('ref.mp4')],
      warn,
    });

    expect(refs).toHaveLength(1);
    expect(refs[0]!.sheetPath).toBeNull();
    expect(hasReferenceVideoSheets(refs)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('ffprobe 失败时只告警并跳过，不阻塞任务', async () => {
    const exec = vi.fn(async (cmd: string) => {
      if (cmd.startsWith('mkdir ')) return { exitCode: 0, stdout: '', stderr: '', durationMs: 5 };
      return { exitCode: 1, stdout: '', stderr: 'invalid data', durationMs: 15 };
    });
    const warn = vi.fn();

    const refs = await prepareReferenceVideos({
      sandbox: { exec },
      staged: [file('broken.mp4')],
      warn,
    });

    expect(refs).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(referenceVideoPromptSection(refs)).toBe('');
  });
});
