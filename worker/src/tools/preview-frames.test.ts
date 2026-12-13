// 视频截帧减肥：preview_frames 工具（打包一次 + 浏览器开一次，代替逐帧 remotion still）。
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { ExecResult, Sandbox } from '@fcloud/shared';
import {
  isRemotionStillCommand,
  normalizePreviewFrames,
  parsePreviewOutput,
  PREVIEW_DEFAULT_FRAMES,
  PREVIEW_SCRIPT,
  PREVIEW_SCRIPT_PATH,
  previewFramesCommand,
  previewFramesTool,
  renderVideoCommand,
  type ToolContext,
} from './index.js';

function fakeSandbox(result: ExecResult) {
  const calls: string[] = [];
  const writes: Array<{ path: string; content: string }> = [];
  const sandbox = {
    id: 'fake',
    async exec(cmd: string): Promise<ExecResult> {
      calls.push(cmd);
      return result;
    },
    async writeFile(path: string, content: string) {
      writes.push({ path, content });
    },
    async readFile() { return new Uint8Array(); },
    async putArchive() {},
    async getArchive() { return new Uint8Array(); },
    async destroy() {},
  } as unknown as Sandbox;
  return { sandbox, calls, writes };
}

const okJson = (frames: Array<{ frame: number; bytes: number }>): string =>
  `Bundling...\n${JSON.stringify({ ok: true, durationInFrames: 300, fps: 30, width: 1280, height: 720, frames: frames.map((f) => ({ ...f, file: `/tmp/preview/frame-${f.frame}.jpeg` })) })}\n`;

describe('isRemotionStillCommand', () => {
  it('认 npx / 版本号 / 路径形式；不认 render 与普通命令', () => {
    for (const cmd of [
      'npx remotion still src/index.ts Main /tmp/f.png --frame=60',
      'cd /workspace/video && for fr in 60 300; do npx remotion still src/index.ts Main /tmp/a$fr.png --frame=$fr; done',
      'npx remotion@4.0.548 still src/index.ts Main /tmp/f.png',
      '/opt/remotion/node_modules/.bin/remotion still src/index.ts Main /tmp/f.png',
    ]) expect(isRemotionStillCommand(cmd), cmd).toBe(true);
    for (const cmd of ['npx remotion render src/index.ts Main out.mp4', 'echo stillness', 'cat remotion/still.md'])
      expect(isRemotionStillCommand(cmd), cmd).toBe(false);
  });
});

describe('normalizePreviewFrames', () => {
  it('不传用默认三帧；去重升序；超过 6 个或非整数拒绝', () => {
    expect(normalizePreviewFrames(undefined)).toEqual({ ok: true, frames: PREVIEW_DEFAULT_FRAMES });
    expect(normalizePreviewFrames([300, 30, 30, 150])).toEqual({ ok: true, frames: [30, 150, 300] });
    expect(normalizePreviewFrames([1, 2, 3, 4, 5, 6, 7]).ok).toBe(false);
    expect(normalizePreviewFrames([]).ok).toBe(false);
    for (const bad of [[1.5], [-1], ['60'], [100001]]) expect(normalizePreviewFrames(bad).ok, JSON.stringify(bad)).toBe(false);
  });
});

describe('previewFramesCommand', () => {
  it('沿用渲染的内存限制，跑完删掉脚本并保留退出码', () => {
    const cmd = previewFramesCommand('Main', [30, 150]);
    expect(cmd).toContain('MALLOC_ARENA_MAX=2');
    expect(cmd).toContain('--max-old-space-size=384');
    expect(cmd).toContain(`node '${PREVIEW_SCRIPT_PATH}' 'Main' 30,150 /tmp/preview`);
    expect(cmd.trim().split('\n').at(-1)).toBe('exit $code');
    expect(cmd).toContain(`rm -f '${PREVIEW_SCRIPT_PATH}'`);
  });

  it('脚本只打包一次、只开一次浏览器', () => {
    expect(PREVIEW_SCRIPT.match(/await bundle\(/g)).toHaveLength(1);
    expect(PREVIEW_SCRIPT.match(/openBrowser\(/g)).toHaveLength(1);
    expect(PREVIEW_SCRIPT).toContain('puppeteerInstance: browser');
    expect(PREVIEW_SCRIPT).toContain('frames.some((done) => done.frame === frame)');
  });
});

// 3.1.2 线上事故：按换行切 renderVideoCommand 时切断了多行 awk 程序的引号，
// 每次执行 0.3 秒就语法错误；单测只断言了「包含」，没发现。这里用 bash -n 做真正的语法检查。
const bashAvailable = spawnSync('bash', ['-c', 'exit 0'], { stdio: 'ignore' }).status === 0;
describe.skipIf(!bashAvailable)('生成的命令能被 bash 解析（bash -n）', () => {
  it('preview_frames 与 render_video 的命令都没有语法错误', () => {
    for (const cmd of [previewFramesCommand('Main', [30, 150]), renderVideoCommand('Main', '/workspace/dist/video.mp4')]) {
      const res = spawnSync('bash', ['-n', '-c', cmd], { encoding: 'utf8' });
      expect(res.status, `${res.stderr}\n${cmd}`).toBe(0);
    }
  });

  it('awk 程序整段保留（没有被按行切断）', () => {
    const cmd = previewFramesCommand('Main', [30]);
    expect(cmd).toContain('Cpus_allowed_list:');
    expect(cmd).toContain('taskset -pc "$cpus" "$$"');
  });
});

describe('parsePreviewOutput', () => {
  it('取最后一行结果 JSON，忽略前面的日志；没有结果返回 null', () => {
    expect(parsePreviewOutput(okJson([{ frame: 30, bytes: 20_000 }]))?.frames[0]?.frame).toBe(30);
    expect(parsePreviewOutput('Bundling...\n{not json}\n')).toBeNull();
  });
});

describe('previewFramesTool.run', () => {
  it('写脚本 → 执行一次 → 标出疑似空白帧，并用 withOp 记成 exec_heavy', async () => {
    const { sandbox, calls, writes } = fakeSandbox({ exitCode: 0, stdout: okJson([{ frame: 30, bytes: 20_000 }, { frame: 299, bytes: 2_000 }]), stderr: '', durationMs: 40_000 });
    const ops: Array<{ kind: string; detail?: string | null }> = [];
    const ctx: ToolContext = {
      sandbox,
      withOp: async (input, fn) => {
        ops.push({ kind: input.kind, detail: input.detail ?? null });
        return fn();
      },
    };
    const res = await previewFramesTool.run({ frames: [30, 400] }, ctx);
    expect(res.ok).toBe(true);
    expect(writes.map((w) => w.path)).toEqual([PREVIEW_SCRIPT_PATH]);
    // 截帧命令只跑一次（之后的调用是 3.10.0 读帧图给模型看）
    expect(calls.filter((c) => JSON.stringify(c).includes('.fcloud-preview.cjs'))).toHaveLength(1);
    expect(res.summary).toContain('疑似空白：299');
    const body = JSON.parse(res.content);
    expect(body.frames.map((f: { frame: number; suspectedBlank: boolean }) => [f.frame, f.suspectedBlank])).toEqual([[30, false], [299, true]]);
    expect(ops).toEqual([{ kind: 'exec_heavy', detail: 'preview_frames Main 30,400' }]);
  });

  it('失败时返回 stderr 末尾；参数错误不执行', async () => {
    const failing = fakeSandbox({ exitCode: 1, stdout: '', stderr: 'Error: Could not find composition with ID Mian', durationMs: 5_000 });
    const res = await previewFramesTool.run({ composition: 'Mian' }, { sandbox: failing.sandbox });
    expect(res.ok).toBe(false);
    expect(res.summary).toContain('Could not find composition');

    const bad = fakeSandbox({ exitCode: 0, stdout: '', stderr: '', durationMs: 1 });
    const res2 = await previewFramesTool.run({ frames: [1, 2, 3, 4, 5, 6, 7] }, { sandbox: bad.sandbox });
    expect(res2.ok).toBe(false);
    expect(bad.calls).toEqual([]);
  });
});
