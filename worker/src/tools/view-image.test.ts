import { describe, expect, it } from 'vitest';
import type { ExecResult, Sandbox } from '@fcloud/shared';
import { loadImageForModel, resolveImagePath, viewImageTool } from './index.js';

/** 假沙箱：按命令关键字返回结果；readFile 返回固定字节。 */
function sandbox(opts: { size?: string; ffmpegOk?: boolean; files?: Record<string, Uint8Array> }) {
  const calls: string[] = [];
  const sb = {
    id: 'fake',
    async exec(cmd: string): Promise<ExecResult> {
      calls.push(cmd);
      if (cmd.includes('wc -c')) return { exitCode: 0, stdout: `${opts.size ?? '1000'}\n`, stderr: '', durationMs: 1 };
      if (cmd.includes('ffmpeg')) return { exitCode: opts.ffmpegOk === false ? 1 : 0, stdout: '', stderr: opts.ffmpegOk === false ? 'Invalid data found' : '', durationMs: 1 };
      return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
    },
    async readFile(path: string) {
      if (path.startsWith('/tmp/.fcloud-view/')) return new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]);
      return opts.files?.[path] ?? new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    },
    async writeFile() {},
    async putArchive() {},
    async getArchive() { return new Uint8Array(); },
    async destroy() {},
  } as unknown as Sandbox;
  return { sb, calls };
}

describe('view_image（3.10.0）', () => {
  it('路径：/workspace 下、预览帧和验收截图目录可以；其他地方不行', () => {
    expect(resolveImagePath('.fcloud/uploads/a.png')).toBe('/workspace/.fcloud/uploads/a.png');
    expect(resolveImagePath('/tmp/preview/frame-30.jpeg')).toBe('/tmp/preview/frame-30.jpeg');
    expect(resolveImagePath('/tmp/.fcloud-shots/mobile.png')).toBe('/tmp/.fcloud-shots/mobile.png');
    expect(() => resolveImagePath('/etc/passwd')).toThrow();
    expect(() => resolveImagePath('/tmp/preview/../../etc/passwd')).toThrow();
  });

  it('ffmpeg 缩到 1280 宽转 JPEG，返回 data URL', async () => {
    const { sb, calls } = sandbox({});
    const img = await loadImageForModel(sb, '/workspace/a.webp');
    expect('url' in img && img.url.startsWith('data:image/jpeg;base64,')).toBe(true);
    expect(calls.find((c) => c.includes('ffmpeg'))).toContain("scale='min(1280,iw)':-2");
  });

  it('ffmpeg 失败：小 png 原样发；不认识的格式报错；太大不读', async () => {
    const png = await loadImageForModel(sandbox({ ffmpegOk: false }).sb, '/workspace/a.png');
    expect('url' in png && png.url.startsWith('data:image/png;base64,')).toBe(true);
    const svg = await loadImageForModel(sandbox({ ffmpegOk: false }).sb, '/workspace/a.svg');
    expect('error' in svg).toBe(true);
    const huge = await loadImageForModel(sandbox({ size: String(30 * 1024 * 1024) }).sb, '/workspace/a.png');
    expect('error' in huge && huge.error).toContain('太大');
  });

  it('工具结果带 images；全读不到时 ok=false；超过 4 张拒绝', async () => {
    const { sb } = sandbox({});
    const res = await viewImageTool.run({ paths: ['a.png', '/etc/x.png'] }, { sandbox: sb });
    expect(res.ok).toBe(true);
    expect(res.images).toHaveLength(1);
    expect(res.images![0]!.label).toBe('/workspace/a.png');
    expect(res.content).not.toContain('base64');
    const none = await viewImageTool.run({ paths: ['/etc/x.png'] }, { sandbox: sb });
    expect(none.ok).toBe(false);
    const many = await viewImageTool.run({ paths: ['1', '2', '3', '4', '5'] }, { sandbox: sb });
    expect(many.ok).toBe(false);
  });
});
