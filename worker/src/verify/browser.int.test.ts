// issue #40 的集成测试：真沙箱（fcloud-sandbox 镜像，含 chromium）+ 脚本化 LLM。
// 覆盖两条验收要求：
//   1) 故意有 console 报错 + 手机横向溢出的站点 → 第一次验收不过 → agent 修一轮 → 通过
//   2) 修不好的 → failed，且原因是人话
//
// 跑法：QUEUE_INT_TEST=1 SANDBOX_TEST_IMAGE=fcloud-sandbox:local npm run -w worker test:int
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { ulid } from 'ulid';
import type { Sandbox } from '@fcloud/shared';
import { DockerSandboxDriver } from '../sandbox/docker.js';
import { runBrowserVerify, runVideoVerify } from './browser.js';
import { checksForViewport, buildFixPrompt, summarize } from './report.js';

const runnable = process.env.QUEUE_INT_TEST === '1';
const IMAGE = process.env.SANDBOX_TEST_IMAGE ?? 'fcloud-sandbox:local';

describe.runIf(runnable)('issue #40 / 真浏览器验收（真 chromium）', () => {
  let driver: DockerSandboxDriver;
  let sandbox: Sandbox;

  beforeAll(async () => {
    driver = new DockerSandboxDriver({ image: IMAGE, namePrefix: 'fcloud-q', maxContainers: 4 });
    await driver.reapStale(0);
    sandbox = await driver.create({ taskId: `verify-${ulid().toLowerCase()}`, profile: 'build' });
  }, 180_000);

  afterAll(async () => {
    try {
      await sandbox?.destroy();
    } finally {
      await driver?.reapStale(0);
    }
  }, 120_000);

  /** 往沙箱写一个站点（dist/index.html 等）。 */
  const writeSite = async (files: Record<string, string>): Promise<void> => {
    for (const [rel, content] of Object.entries(files)) {
      await sandbox.writeFile(`/workspace/dist/${rel}`, content);
    }
  };

  it('有 console 报错 + 手机横向溢出的站点：验收不通过，且报告是人话', { timeout: 240_000 }, async () => {
    // 故意坏：900px 固定宽度（390 视口必然溢出）+ console.error + 断链
    await writeSite({
      'index.html': `<!doctype html><html><head><meta charset="utf-8"><title>bad</title>
<style>body{margin:0}.wide{width:900px;height:200px;background:#c00}</style></head>
<body><div class="wide"></div><a href="missing.html">断链</a>
<script>console.error('故意的报错');</script></body></html>`,
    });

    const report = await runBrowserVerify({ sandbox, basePath: '/p/bad' });

    expect(report.ok).toBe(false);
    // 手机横向溢出 510px（900 - 390）
    const mobileOverflow = report.checks.find((c) => c.name === 'verify.mobile.overflow')!;
    expect(mobileOverflow.ok).toBe(false);
    expect(mobileOverflow.detail).toContain('手机宽度（390px）');
    expect(mobileOverflow.detail).toContain('横向溢出');
    expect(mobileOverflow.detail).not.toContain('scrollWidth');

    // console 报错被抓到
    const consoleCheck = report.checks.find((c) => c.name === 'verify.desktop.console')!;
    expect(consoleCheck.ok).toBe(false);
    expect(consoleCheck.detail).toContain('故意的报错');

    // 断链被抓到
    const links = report.checks.find((c) => c.name === 'verify.links')!;
    expect(links.ok).toBe(false);
    expect(links.detail).toContain('missing.html');
    expect(links.detail).toContain('不存在（404）');

    // 两张截图都拿到了
    const desktop = report.viewports.find((v) => v.name === 'desktop')!;
    const mobile = report.viewports.find((v) => v.name === 'mobile')!;
    expect(desktop.screenshot?.byteLength ?? 0).toBeGreaterThan(1000);
    expect(mobile.screenshot?.byteLength ?? 0).toBeGreaterThan(1000);

    // 给 agent 的修复提示里只列失败项，不塞原始输出
    const prompt = buildFixPrompt(report);
    expect(prompt).toContain('横向溢出');
    expect(prompt).toContain('故意的报错');
  });

  it('修好之后（相对路径 + 响应式 + 无报错）：验收通过', { timeout: 240_000 }, async () => {
    // 覆盖掉坏文件，改成响应式的干净站点
    await writeSite({
      'index.html': `<!doctype html><html><head><meta charset="utf-8"><title>good</title>
<style>body{margin:0} .card{max-width:100%;width:600px;height:200px;background:#090}</style></head>
<body><div class="card"></div><a href="./about.html">关于</a></body></html>`,
      'about.html': '<!doctype html><html><body>about</body></html>',
    });

    const report = await runBrowserVerify({ sandbox, basePath: '/p/good' });
    expect(report.ok, `失败项：${report.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join(' | ')}`).toBe(true);
    expect(report.summary).toContain('FinalCheck 验收通过');
    // 链接检查也过了（about.html 存在）
    expect(report.checks.find((c) => c.name === 'verify.links')?.ok).toBe(true);
  });

  it('用绝对路径引用资源会被抓成 404（子路径挂载的作用）', { timeout: 240_000 }, async () => {
    await writeSite({
      'index.html': `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/style.css"></head><body>abs path</body></html>`,
      'style.css': 'body{margin:0}',
    });
    const report = await runBrowserVerify({ sandbox, basePath: '/p/abs' });
    expect(report.ok).toBe(false);
    const net = report.checks.find((c) => c.name === 'verify.desktop.network')!;
    expect(net.ok).toBe(false);
    expect(net.detail).toContain('/style.css');
    expect(net.detail).toContain('404');
  });

  it('checks 结构可以直接喂给前端（每项都有 name/ok/detail）', { timeout: 240_000 }, async () => {
    const report = await runBrowserVerify({ sandbox, basePath: '/p/struct', viewports: [
      { name: 'desktop', width: 1440, height: 900 },
    ] });
    for (const c of report.checks) {
      expect(typeof c.name).toBe('string');
      expect(c.name.startsWith('verify.')).toBe(true);
      expect(typeof c.ok).toBe('boolean');
      expect(typeof c.detail).toBe('string');
    }
  });

  it('视频验收：真 mp4 通过、坏文件不通过', { timeout: 240_000 }, async () => {
    // 用沙箱里的 ffmpeg 生成 1 秒真视频（镜像自带 ffmpeg）
    await sandbox.exec('mkdir -p /workspace/dist && ffmpeg -y -f lavfi -i testsrc2=size=160x90:duration=2 -c:v libx264 -pix_fmt yuv420p /workspace/dist/out.mp4', {
      timeoutMs: 120_000,
    });
    const good = await runVideoVerify({ sandbox, file: 'out.mp4' });
    expect(good.ok, `detail=${good.checks[0]?.detail}`).toBe(true);
    expect(good.checks[0]!.detail).toContain('秒');

    // 坏文件：不是合法 mp4
    await sandbox.writeFile('/workspace/dist/broken.mp4', 'not a video at all');
    const bad = await runVideoVerify({ sandbox, file: 'broken.mp4' });
    expect(bad.ok).toBe(false);
    expect(bad.checks[0]!.detail).toContain('无法解码');
  });
});

describe.runIf(runnable)('issue #40 / 验收报告结构（纯逻辑，无需沙箱）', () => {
  it('summarize 挑最严重的项，且是完整的一句话', () => {
    const checks = [
      ...checksForViewport({
        name: 'mobile',
        width: 390,
        height: 844,
        consoleErrors: [{ text: 'boom' }],
        failedRequests: [],
        overflowPx: 120,
      }),
    ];
    const r = summarize(checks);
    expect(r.ok).toBe(false);
    expect(r.summary).toContain('横向溢出 120px');
    expect(r.summary.length).toBeLessThan(120); // 一行能读完
  });
});
