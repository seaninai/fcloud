// issue #114：render_video 专用工具。
//
// 覆盖 issue 第 5 条要求的单测：参数校验（路径越界拒绝）、exec 拦截、返回值格式，
// 以及第 2 条的 withOp 记录（前后采样 + 落库由 ops 负责，这里只断言工具把该传的都传了）。
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { ExecResult, Sandbox } from '@fcloud/shared';
import type { OpKind, OpMetrics } from '../agent/ops.js';
import {
  execTool,
  isRemotionRenderCommand,
  normalizeComposition,
  RENDER_VIDEO_DEFAULT_OUTPUT,
  RENDER_VIDEO_TIMEOUT_MS,
  renderVideoCommand,
  renderVideoTool,
  resolveRenderOutput,
  stderrTail,
  toolsForTask,
  hasImageUpload,
  type ToolContext,
} from './index.js';

const awkAvailable = spawnSync('awk', ['BEGIN { exit 0 }'], { stdio: 'ignore' }).status === 0;

interface FakeSandbox extends Sandbox {
  calls: string[];
}

/** 只认两类命令：渲染命令由 `render` 决定，`wc -c` 返回产物大小。 */
function fakeSandbox(render: (cmd: string) => ExecResult, size: number | null = 2_400_000): FakeSandbox {
  const calls: string[] = [];
  return {
    id: 'fake',
    calls,
    async exec(cmd: string): Promise<ExecResult> {
      calls.push(cmd);
      if (cmd.startsWith('wc -c <')) {
        return {
          exitCode: size === null ? 1 : 0,
          stdout: size === null ? '' : `${size}\n`,
          stderr: '',
          durationMs: 1,
        };
      }
      return render(cmd);
    },
    async writeFile() {},
    async readFile() {
      return new Uint8Array();
    },
    async putArchive() {},
    async getArchive() {
      return new Uint8Array();
    },
    async destroy() {},
  } as unknown as FakeSandbox;
}

const okRender = (): ExecResult => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 120_000 });

interface RecordedOp {
  kind: OpKind;
  detail?: string | null;
  ok?: boolean | ((result: unknown) => boolean);
}

/** 按 ops.withOp 的契约做假实现：执行 fn → 按 ok 回调判定 → 回传实测值。 */
function fakeWithOp(
  recorded: RecordedOp[],
  metrics: OpMetrics = { cpuMs: 12_345, memPeakBytes: 678_000_000, memDeltaBytes: 12_000_000, wallMs: 4_321 },
) {
  return async <T>(input: RecordedOp & { onMeasured?: (m: OpMetrics) => void }, fn: () => Promise<T>): Promise<T> => {
    const result = await fn();
    recorded.push({ kind: input.kind, detail: input.detail ?? null, ok: input.ok });
    input.onMeasured?.(metrics);
    return result;
  };
}

describe('isRemotionRenderCommand（exec 拦截，issue #114 第 4 条）', () => {
  it('认各种写法的 remotion render', () => {
    for (const cmd of [
      'npx remotion render src/index.ts Main /workspace/dist/video.mp4',
      'cd /workspace/video && npx remotion render src/index.ts Main out.mp4 --concurrency=1',
      '/opt/remotion/node_modules/.bin/remotion render src/index.ts Main out.mp4',
      'npx remotion@4.0.548 render src/index.ts Main out.mp4',
      'REMOTION Render src/index.ts Main out.mp4',
    ]) {
      expect(isRemotionRenderCommand(cmd), cmd).toBe(true);
    }
  });

  it('不拦 remotion still（看单帧）与普通命令', () => {
    for (const cmd of [
      'npx remotion still src/index.ts Main /tmp/f.png --frame=60',
      'ls -lh /workspace/dist',
      'echo remotionrender',
      'cat remotion/README.md',
    ]) {
      expect(isRemotionRenderCommand(cmd), cmd).toBe(false);
    }
  });

  it('exec 工具遇到渲染命令：直接返回提示，不执行', async () => {
    const sandbox = fakeSandbox(okRender);
    const res = await execTool.run({ cmd: 'npx remotion render src/index.ts Main out.mp4' }, { sandbox });
    expect(res.ok).toBe(false);
    expect(res.summary).toContain('已拦截');
    expect(JSON.parse(res.content).error).toContain('请用 render_video 工具渲染');
    expect(sandbox.calls).toEqual([]); // 一次都没执行
  });

  it('exec 遇到 remotion still：拦下并提示改用 preview_frames；普通命令照常执行', async () => {
    const sandbox = fakeSandbox(okRender);
    const res = await execTool.run({ cmd: 'npx remotion still src/index.ts Main /tmp/f.png' }, { sandbox });
    expect(res.ok).toBe(false);
    expect(JSON.parse(res.content).error).toContain('preview_frames');
    await execTool.run({ cmd: 'ls /workspace/dist' }, { sandbox });
    expect(sandbox.calls).toEqual(['ls /workspace/dist']);
  });
});

describe('参数校验', () => {
  it('composition 默认 Main；非法字符（命令注入）拒绝', () => {
    expect(normalizeComposition(undefined)).toEqual({ ok: true, composition: 'Main' });
    expect(normalizeComposition('Promo')).toEqual({ ok: true, composition: 'Promo' });
    for (const bad of ['Main; rm -rf /', 'Main && echo x', '../Main', 'a b', 'x'.repeat(101)]) {
      expect(normalizeComposition(bad).ok, bad).toBe(false);
    }
  });

  it('输出默认 dist/video.mp4；相对路径按 /workspace 解析', () => {
    expect(resolveRenderOutput(undefined)).toEqual({ ok: true, output: RENDER_VIDEO_DEFAULT_OUTPUT });
    expect(resolveRenderOutput('dist/promo.mp4')).toEqual({ ok: true, output: '/workspace/dist/promo.mp4' });
    expect(resolveRenderOutput('/workspace/dist/a/b.mp4')).toEqual({ ok: true, output: '/workspace/dist/a/b.mp4' });
  });

  it('输出越界（不在 /workspace/dist 下）一律拒绝', () => {
    for (const bad of ['/workspace/evil.mp4', '../etc/passwd', '/workspace/dist', '/workspace/distx/a.mp4', '~/a.mp4']) {
      const res = resolveRenderOutput(bad);
      expect(res.ok, bad).toBe(false);
      if (!res.ok) expect(res.error.length).toBeGreaterThan(0);
    }
  });

  it('工具本身：参数非法时不执行渲染，返回 error', async () => {
    const sandbox = fakeSandbox(okRender);
    // /workspace 内但不在 dist 下 → 命中「必须在 /workspace/dist 下」
    const res = await renderVideoTool.run({ output: '/workspace/evil.mp4' }, { sandbox });
    expect(res.ok).toBe(false);
    expect(JSON.parse(res.content).error).toContain('/workspace/dist');
    expect(sandbox.calls).toEqual([]);
  });

  it('固定单步渲染命令、内存参数与超时', () => {
    const command = renderVideoCommand('Main', '/workspace/dist/video.mp4');
    expect(command.startsWith("cd '/workspace/video' || exit $?\n")).toBe(true);
    expect(command.split('\n').at(-1)).toBe(
      'env MALLOC_ARENA_MAX=2 NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=384" ' +
        "npx remotion render src/index.ts 'Main' '/workspace/dist/video.mp4' " +
        '--browser-executable=/usr/bin/chromium --concurrency=1 --log=error --bundle-cache=false',
    );
    expect(command).toContain("/proc/self/status 2>/dev/null) || cpus=''\n");
    expect(command).toContain('if [ -n "$cpus" ] && command -v taskset >/dev/null 2>&1; then taskset -pc "$cpus" "$$" >/dev/null 2>&1 || true; fi\n');
    expect(RENDER_VIDEO_TIMEOUT_MS).toBe(600_000);
  });

  it.runIf(awkAvailable).each([
    ['Cpus_allowed_list:\t12-15,31', '12,13'],
    ['Cpus_allowed_list:\t7,14-19,25', '7,14'],
    ['Cpus_allowed_list:\t20,42', '20,42'],
    ['Cpus_allowed_list:\t23', '23'],
    ['Name:\tawk', ''],
  ])('从 %j 选出可用 CPU %j', (status, cpus) => {
    const command = renderVideoCommand('Main', '/workspace/dist/video.mp4');
    const program = command.match(/cpus=\$\(awk '([^']+)' \/proc\/self\/status/)?.[1];
    expect(program).toBeDefined();
    const parsed = spawnSync('awk', [program!], { input: status + '\n', encoding: 'utf8' });
    expect(parsed.error).toBeUndefined();
    expect(parsed.status, parsed.stderr).toBe(0);
    expect(parsed.stdout.trim()).toBe(cpus);
  });
});

describe('toolsForTask（issue #114 审查意见：render_video 只给视频任务）', () => {
  const names = (type: Parameters<typeof toolsForTask>[0]): string[] =>
    toolsForTask(type).map((tool) => tool.schema.function.name);

  it('视频任务带 render_video，也带 review_diff（issue #32 进通用清单）', () => {
    expect(names('video')).toEqual([
      'read_file', 'write_file', 'edit_file', 'list_dir', 'grep', 'grep_log', 'exec', 'apply_design',
      'web_fetch', 'web_search', 'review_diff', 'render_video', 'preview_frames',
    ]);
  });

  it('其他任务带 11 个通用工具（含联网 + review_diff + grep_log + apply_design），schemas 里没有 render_video', () => {
    for (const type of ['site', 'slides', 'review', 'docx', 'xlsx'] as const) {
      expect(names(type), type).toEqual(['read_file', 'write_file', 'edit_file', 'list_dir', 'grep', 'grep_log', 'exec', 'apply_design', 'web_fetch', 'web_search', 'review_diff']);
      expect(names(type), type).not.toContain('render_video');
      expect(names(type), type).not.toContain('preview_frames');
    }
  });
});

describe('view_image 按需给（3.10.2）', () => {
  it('默认不给；viewImage:true 才给', () => {
    expect(toolsForTask('site').map((t) => t.schema.function.name)).not.toContain('view_image');
    expect(toolsForTask('site', { viewImage: true }).map((t) => t.schema.function.name)).toContain('view_image');
    expect(toolsForTask('video', { viewImage: true }).map((t) => t.schema.function.name)).toContain('preview_frames');
  });

  it('hasImageUpload 按类型或扩展名识别图片', () => {
    expect(hasImageUpload([])).toBe(false);
    expect(hasImageUpload([{ name: 'a.pdf', contentType: 'application/pdf' }])).toBe(false);
    expect(hasImageUpload([{ name: 'sketch.png', contentType: 'application/octet-stream' }])).toBe(true);
    expect(hasImageUpload([{ name: 'x', contentType: 'image/jpeg' }])).toBe(true);
  });
});

describe('返回值格式', () => {
  it('成功：ok + 耗时 / CPU / 内存峰值 / 文件大小', async () => {
    const sandbox = fakeSandbox(okRender, 2_400_000);
    const recorded: RecordedOp[] = [];
    const logged: string[] = [];
    const ctx: ToolContext = { sandbox, withOp: fakeWithOp(recorded), log: (m) => logged.push(m) };

    const res = await renderVideoTool.run({ composition: 'Promo' }, ctx);

    expect(res.ok).toBe(true);
    const data = JSON.parse(res.content);
    expect(data).toMatchObject({
      ok: true,
      composition: 'Promo',
      output: '/workspace/dist/video.mp4',
      exitCode: 0,
      durationMs: 4_321,
      cpuMs: 12_345,
      memPeakBytes: 678_000_000,
      sizeBytes: 2_400_000,
    });
    // 渲染 + 量产物大小：两次 exec，渲染那条必须是固定命令
    expect(sandbox.calls).toHaveLength(2);
    expect(sandbox.calls[0]).toBe(renderVideoCommand('Promo', '/workspace/dist/video.mp4'));
    // worker 日志里要有耗时 / CPU / 内存
    expect(logged.join('\n')).toContain('render_video');
    expect(logged.join('\n')).toContain('CPU=12345ms');
    expect(logged.join('\n')).toContain('678000000B');
  });

  it('失败：ok=false，带 stderr 最后 40 行（多了截掉、少了全给）', async () => {
    const lines = Array.from({ length: 50 }, (_, i) => `err line ${i + 1}`);
    const sandbox = fakeSandbox(() => ({ exitCode: 1, stdout: '', stderr: lines.join('\n'), durationMs: 9_000 }));
    const recorded: RecordedOp[] = [];
    const res = await renderVideoTool.run({}, { sandbox, withOp: fakeWithOp(recorded) });

    expect(res.ok).toBe(false);
    const data = JSON.parse(res.content);
    expect(data.ok).toBe(false);
    expect(data.stderrTail).toHaveLength(40);
    expect(data.stderrTail[0]).toBe('err line 11'); // 最后 40 行
    expect(data.stderrTail.at(-1)).toBe('err line 50');
    expect(data.sizeBytes).toBeNull();
    // withOp 收到的 ok 回调对失败结果返回 false（落库的 task_ops 要标失败）
    expect(recorded).toHaveLength(1);
    expect(typeof recorded[0]!.ok).toBe('function');
    expect((recorded[0]!.ok as (r: unknown) => boolean)({ exec: { exitCode: 1 }, sizeBytes: null })).toBe(false);
  });

  it('超时（exit -1）的文案说明是超时', async () => {
    const sandbox = fakeSandbox(() => ({ exitCode: -1, stdout: '', stderr: 'killed', durationMs: 600_000 }));
    const res = await renderVideoTool.run({}, { sandbox });
    expect(res.ok).toBe(false);
    expect(res.summary).toContain('超时');
  });

  it('退出码 0 但没有产出文件：判失败并给出可读原因', async () => {
    const sandbox = fakeSandbox(okRender, null);
    const res = await renderVideoTool.run({}, { sandbox });
    expect(res.ok).toBe(false);
    const data = JSON.parse(res.content);
    expect(data.error).toContain('不存在或为空');
    expect(res.summary).toContain('没有产出文件');
  });

  it('stderrTail：stderr 为空时退回 stdout', () => {
    expect(stderrTail({ stdout: 'a\nb\n', stderr: '' }, 5)).toEqual(['a', 'b']);
  });
});

describe('withOp 记录（issue #114 第 2 条）', () => {
  it('把 kind=render_video、命令文本、成功与否交给 withOp', async () => {
    const sandbox = fakeSandbox(okRender);
    const recorded: RecordedOp[] = [];
    await renderVideoTool.run({}, { sandbox, withOp: fakeWithOp(recorded) });

    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.kind).toBe('render_video');
    expect(recorded[0]!.detail).toContain('npx remotion render');
  });

  it('没传 withOp（单测 / 老调用方）也能跑，只是不记录', async () => {
    const sandbox = fakeSandbox(okRender);
    const res = await renderVideoTool.run({}, { sandbox });
    expect(res.ok).toBe(true);
    expect(JSON.parse(res.content).sizeBytes).toBe(2_400_000);
  });
});
