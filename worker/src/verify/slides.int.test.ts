// slides 验收的集成测试：对着真 Docker 沙箱跑一遍。
//
// 覆盖：pptxgenjs 预装 helper 生成 6 页 deck → Impress 全页转 PDF → 页数 / 空白页 / 字体 / 16:9 / 预览图。
// 这些行为依赖镜像里的 LibreOffice Impress / poppler / Noto CJK，单测覆盖不到。
//
// 运行：SANDBOX_INT_TEST=1 SANDBOX_TEST_IMAGE=<镜像> \
//         npm run -w worker test:int -- src/verify/slides.int.test.ts
import { describe, expect, it } from 'vitest';
import type { Sandbox } from '@fcloud/shared';
import { DockerSandboxDriver } from '../sandbox/docker.js';
import { runSlidesVerify } from './slides.js';

const IMAGE = process.env.SANDBOX_TEST_IMAGE ?? 'fcloud-sandbox:local';
const runnable = process.env.SANDBOX_INT_TEST === '1';

const DECK = {
  title: '季度复盘',
  subtitle: '2026 Q3',
  slides: [
    { title: '季度复盘', subtitle: '2026 Q3' },
    { title: '核心数据', bullets: ['收入 1.2 亿，同比 +18%', '毛利率 42%'] },
    {
      title: '渠道结构',
      bullets: ['直营占比 62%'],
      table: { headers: ['渠道', '占比'], rows: [['直营', '62%'], ['经销', '38%']] },
    },
    {
      title: '季度增长',
      bullets: ['连续 4 个季度增长'],
      chart: { type: 'bar', categories: ['Q1', 'Q2', 'Q3'], series: [{ name: '收入', values: [10, 14, 18] }] },
    },
    { title: '下一步', bullets: ['拓展华东市场', '提升复购率'] },
    { title: '谢谢', bullets: ['Q & A'] },
  ],
};

function expectPng(screenshot: Uint8Array | undefined): { width: number; height: number } {
  expect(screenshot?.byteLength).toBeGreaterThan(1000);
  const png = Buffer.from(screenshot!);
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  expect(width).toBe(1200);
  expect(height).toBeGreaterThan(0);
  expect(height).toBeLessThanOrEqual(2400);
  return { width, height };
}

describe.runIf(runnable)('slides 验收（真 Docker 沙箱）', () => {
  const driver = new DockerSandboxDriver({ image: IMAGE, namePrefix: 'fcloud-pptx-int' });

  it('6 页 deck：生成 → PDF → 页数/空白/字体/16:9/预览全部通过', async () => {
    const sandbox: Sandbox = await driver.create({ taskId: `pptx-int-${Date.now()}`, profile: 'office' });
    try {
      await sandbox.exec('mkdir -p /workspace/dist', { timeoutMs: 30_000 });
      await sandbox.writeFile('/workspace/deck.json', JSON.stringify(DECK));
      const gen = await sandbox.exec(
        'node /opt/pptx/build.mjs /workspace/deck.json "/workspace/dist/季度复盘.pptx"',
        { cwd: '/workspace', timeoutMs: 120_000 },
      );
      expect(gen.exitCode, gen.stderr).toBe(0);
      expect(gen.stdout).toContain('"slides":6');

      // 结构断言：16:9、Noto 字体、真实表格、真实图表，而不只是「文件存在」。
      const presentation = await sandbox.exec(
        'unzip -p "/workspace/dist/季度复盘.pptx" ppt/presentation.xml',
        { timeoutMs: 30_000 },
      );
      expect(presentation.stdout).toContain('cx="9144000"');
      expect(presentation.stdout).toContain('cy="5143500"');
      const slide1 = await sandbox.exec(
        'unzip -p "/workspace/dist/季度复盘.pptx" ppt/slides/slide1.xml',
        { timeoutMs: 30_000 },
      );
      expect(slide1.stdout).toContain('Noto Sans CJK SC');
      const slide3 = await sandbox.exec(
        'unzip -p "/workspace/dist/季度复盘.pptx" ppt/slides/slide3.xml',
        { timeoutMs: 30_000 },
      );
      expect(slide3.stdout).toContain('<a:tbl');
      const charts = await sandbox.exec(
        'unzip -Z1 "/workspace/dist/季度复盘.pptx" | grep "^ppt/charts/"',
        { timeoutMs: 30_000 },
      );
      expect(charts.stdout.trim()).not.toBe('');

      const report = await runSlidesVerify({
        sandbox,
        file: '季度复盘.pptx',
        prompt: '帮我做一套约 6 页的季度复盘 PPT',
        timeoutMs: 180_000,
      });
      expect(report.summary).toContain('PPTX');
      expect(report.ok, report.checks.map((c) => `${c.name}: ${c.detail}`).join('\n')).toBe(true);
      expect(report.checks.every((check) => check.ok)).toBe(true);
      expect(report.checks.find((c) => c.name === 'verify.slides.pages')?.detail).toContain('6 页');
      expect(report.checks.find((c) => c.name === 'verify.slides.font')?.ok).toBe(true);
      expect(report.checks.find((c) => c.name === 'verify.slides.aspect')?.detail).toContain('16:9');

      const { width, height } = expectPng(report.viewports[0]?.screenshot);
      expect(width / height).toBeCloseTo(16 / 9, 1);

      const pdf = await sandbox.exec('test -s "/workspace/dist/季度复盘.pdf"', { timeoutMs: 10_000 });
      expect(pdf.exitCode).toBe(0);
    } finally {
      await sandbox.destroy();
    }
  }, 300_000);

  it('坏文件：不是合法 pptx 时返回失败 check，不判 infra', async () => {
    const sandbox: Sandbox = await driver.create({ taskId: `pptx-bad-${Date.now()}`, profile: 'office' });
    try {
      await sandbox.exec('mkdir -p /workspace/dist', { timeoutMs: 30_000 });
      await sandbox.writeFile('/workspace/dist/broken.pptx', 'this is not a zip');
      const report = await runSlidesVerify({
        sandbox,
        file: 'broken.pptx',
        prompt: '约 3 页',
        timeoutMs: 60_000,
      });
      expect(report.ok).toBe(false);
      expect(report.infra).toBeUndefined();
      expect(report.checks.find((c) => c.name === 'verify.slides.open')?.ok).toBe(false);
    } finally {
      await sandbox.destroy();
    }
  }, 120_000);
});
