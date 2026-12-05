// issue #114 第 5 条：在真沙箱里用 starter 渲染一次（int test，默认跳过）。
//
// 跑法（要 Docker + 带 /opt/remotion 的沙箱镜像）：
//   SANDBOX_INT_TEST=1 SANDBOX_TEST_IMAGE=fcloud-sandbox:local \
//     npm run -w worker test:int -- src/tools/render-video.int.test.ts
//
// 断言的是端到端：工具真的在沙箱里跑通了 Remotion、产出 mp4、量到 CPU 与耗时，
// 并且 task_ops 里落了一行 render_video（采样 -> 渲染 -> 采样 -> 落库）。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import type { Sandbox } from '@fcloud/shared';
import { DockerSandboxDriver } from '../sandbox/docker.js';
import { createOpsRecorder, type OpMetrics } from '../agent/ops.js';
import type { Db } from '../db/mysql.js';
import { RENDER_VIDEO_DEFAULT_OUTPUT, renderVideoTool, type ToolContext } from './index.js';

const image = process.env.SANDBOX_TEST_IMAGE ?? 'fcloud-sandbox:local';

/** 老镜像里没有 starters/ 时用它：一个不依赖模板的最小 Remotion 工程（同样注册 Main）。
 *  刻意用 640×360 / 30 帧：render profile 只有 1536Mi，Chromium 的常驻内存约 1.4GiB，
 *  720p 的测试工程会压到配额上限（实测 720p/90 帧在这个环境里被 OOM kill）。 */
const MINIMAL_ROOT = `import { AbsoluteFill, Composition, interpolate, useCurrentFrame } from 'remotion';

const Main = () => {
  const frame = useCurrentFrame();
  const x = interpolate(frame, [0, 30], [-100, 100]);
  return (
    <AbsoluteFill style={{ backgroundColor: '#101018', justifyContent: 'center', alignItems: 'center' }}>
      <div style={{ color: '#8ef', fontSize: 32, transform: \`translateX(\${x}px)\` }}>渲染测试</div>
    </AbsoluteFill>
  );
};

export const Root = () => <Composition id="Main" component={Main} width={640} height={360} fps={30} durationInFrames={30} />;
`;

const MINIMAL_INDEX = `import { registerRoot } from 'remotion';
import { Root } from './Root';

registerRoot(Root);
`;

describe.runIf(process.env.SANDBOX_INT_TEST === '1')('render_video（真 Docker 沙箱 + 真 Remotion，默认跳过）', () => {
  let sandbox: Sandbox | undefined;

  beforeAll(async () => {
    const driver = new DockerSandboxDriver({
      image,
      namePrefix: 'zcode114',
      // 与沙箱镜像 / 线上的用户一致（sandbox，UID 10001）：HOME=/home/sandbox 可写，
      // Chromium 的 crashpad 才能起来。驱动默认的 `node`(1000) 在这个镜像里没有可写的 HOME，
      // 实测渲染会 SIGTRAP（`chrome_crashpad_handler: --database is required`）。
      user: process.env.SANDBOX_TEST_USER ?? '10001:10001',
    });
    sandbox = await driver.create({ taskId: ulid().toLowerCase(), profile: 'render' });
    // 按提示词里的步骤准备工程：复制 /opt/remotion 的依赖 + 一个 starter。
    const prep = await sandbox.exec(
      [
        'set -e',
        'mkdir -p /workspace/video /workspace/dist',
        'cd /workspace/video',
        'cp /opt/remotion/package.json .',
        'ln -sfn /opt/remotion/node_modules node_modules',
        // 有 starter 就用 starter（新镜像）；没有就留空，由下面写最小工程
        'if [ -d /opt/remotion/starters/explainer/src ]; then cp -r /opt/remotion/starters/explainer/src .; fi',
      ].join('\n'),
      { timeoutMs: 60_000 },
    );
    expect(prep.exitCode, prep.stderr).toBe(0);

    const hasStarter = await sandbox.exec('test -f /workspace/video/src/index.ts && echo yes || echo no');
    if (hasStarter.stdout.trim() !== 'yes') {
      await sandbox.writeFile('/workspace/video/src/index.ts', MINIMAL_INDEX);
      await sandbox.writeFile('/workspace/video/src/Root.tsx', MINIMAL_ROOT);
    }
  }, 180_000);

  afterAll(async () => {
    await sandbox?.destroy();
  });

  it('渲染出 mp4：返回大小 / 耗时 / CPU，task_ops 有记录', async () => {
    const inserted: Array<Parameters<Db['insertTaskOp']>[0]> = [];
    const db = {
      async insertTaskOp(op: Parameters<Db['insertTaskOp']>[0]) {
        inserted.push(op);
      },
    } as Pick<Db, 'insertTaskOp'>;
    const ops = createOpsRecorder(db, { warn: (m) => console.warn(`[int] ${m}`) });

    let measured: OpMetrics | null = null;
    const ctx: ToolContext = {
      sandbox: sandbox!,
      // 与 lifecycle 的接线一致；额外把 onMeasured 抄一份出来做交叉验证。
      withOp: (input, fn) =>
        ops.withOp(
          {
            ...input,
            taskId: 'int-render',
            sandbox: sandbox!,
            onMeasured: (m) => {
              measured = m;
              input.onMeasured?.(m);
            },
          },
          fn,
        ),
      log: (m) => console.log(`[int] ${m}`),
    };

    const res = await renderVideoTool.run({}, ctx);

    // 工具结果
    expect(res.ok, res.content).toBe(true);
    const data = JSON.parse(res.content) as {
      sizeBytes: number;
      durationMs: number;
      cpuMs: number | null;
      memPeakBytes: number | null;
    };
    // 真的是一个非空 mp4（starter 约 280KB，兜底的最小工程约 32KB）
    expect(data.sizeBytes).toBeGreaterThan(10_000);
    expect(data.durationMs).toBeGreaterThan(0);
    // 采样能读到（沙箱里 cgroup 可读时；读不到也不算失败，但要在 PR 里如实写）
    expect(measured).not.toBeNull();
    expect(data.cpuMs).toBeGreaterThan(0);
    console.log(
      `[int] PR 数据：耗时 ${data.durationMs}ms（${(data.durationMs / 1000).toFixed(1)}s），` +
        `CPU ${data.cpuMs}ms，内存峰值 ${data.memPeakBytes ?? '读不到'}B，产物 ${data.sizeBytes}B`,
    );

    // 产物是真的 mp4，能被解码
    const probe = await sandbox!.exec(
      `ffprobe -v error -show_entries format=duration,size -of csv=p=0 ${RENDER_VIDEO_DEFAULT_OUTPUT}`,
    );
    expect(probe.exitCode, probe.stderr).toBe(0);
    const [duration] = probe.stdout.trim().split(',');
    expect(Number(duration)).toBeGreaterThan(0);
    console.log(`[int] ffprobe duration=${duration}s`);

    // task_ops 落了一行 render_video
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ taskId: 'int-render', kind: 'render_video', ok: true });
    expect(inserted[0]!.cpuMs).toBeGreaterThan(0);
  }, 600_000);
});
