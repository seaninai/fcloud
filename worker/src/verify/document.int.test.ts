// Office 文档验收的集成测试（issue #44）：对着**真** Docker 沙箱跑一遍。
//
// 为什么必须有这一层：验收逻辑里的命令写在 shell 脚本里（unzip 数段落、
// soffice 转 PDF、pdftoppm 转 PNG），这些行为单测覆盖不到——参数写错只有在真镜像里才暴露。
//
// 夹具：fixtures/*.docx|xlsx 提交在仓库里（几 KB），由 make-fixtures.mjs 生成。
// 为什么不在沙箱里 npm i docx 现场生成：实测沙箱内 npm i exceljs 要 2~3 分钟，
// 每个用例重装一遍会让集成测试慢到不可接受；固定夹具还能让断言精确
//（段落数 / 工作表名是确定的）。
//
// 需要：
//   - docker
//   - 一个装了 LibreOffice + poppler-utils 的沙箱镜像
//     （本地可用 fcloud-sandbox-office:probe；CI 用 sandbox/Dockerfile 构建）
//   - SANDBOX_INT_TEST=1
//
// 运行：SANDBOX_INT_TEST=1 SANDBOX_TEST_IMAGE=<镜像> \
//         npm run -w worker test:int -- src/verify/document.int.test.ts
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Sandbox } from '@fcloud/shared';
import { DockerSandboxDriver } from '../sandbox/docker.js';
import { runDocumentVerify } from './document.js';

const IMAGE = process.env.SANDBOX_TEST_IMAGE ?? 'fcloud-sandbox:local';
const runnable = process.env.SANDBOX_INT_TEST === '1';

/** 读一个夹具文件（相对本文件目录）。 */
function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))));
}

function expectPng(screenshot: Uint8Array | undefined) {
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

describe.runIf(runnable)('Office 文档验收（真 Docker 沙箱）', () => {
  // docx / xlsx 在生产环境也使用 office profile。
  const driver = new DockerSandboxDriver({ image: IMAGE, namePrefix: 'fcloud-doc' });

  /** 把夹具写进沙箱的 dist/ 下。 */
  async function placeFixture(sandbox: Sandbox, from: string, to: string): Promise<void> {
    await sandbox.exec('mkdir -p /workspace/dist', { timeoutMs: 30_000 });
    await sandbox.writeFile(`/workspace/dist/${to}`, fixture(from));
  }

  it('docx：能解析出段落与表格，并渲染出首屏预览图', async () => {
    const sandbox = await driver.create({ taskId: 'doc-docx', profile: 'office' });
    try {
      await placeFixture(sandbox, 'weekly.docx', '周报.docx');
      const report = await runDocumentVerify({ sandbox, file: '周报.docx', kind: 'docx' });

      expect(report.infra).toBeUndefined();
      expect(report.ok).toBe(true);
      const parse = report.checks.find((c) => c.name === 'verify.docx.parse')!;
      expect(parse.ok).toBe(true);
      expect(parse.detail).toMatch(/Word 文件可以正常打开（\d+ 个段落/);
      expect(parse.detail).toContain('1 个表格');

      // 预览图（LibreOffice → PDF → PNG）
      expect(report.viewports).toHaveLength(1);
      expect(report.viewports[0]).toMatchObject(expectPng(report.viewports[0]!.screenshot));
      expect(report.checks.some((c) => c.name === 'verify.docx.preview' && c.ok)).toBe(true);
      // 成功文案是文档口径，不是网页的「桌面和手机都能打开」
      expect(report.summary).toContain('文件能正常打开');
    } finally {
      await sandbox.destroy();
    }
  }, 300_000);

  it('xlsx：能读出工作表、没有错误值，并渲染出预览图', async () => {
    const sandbox = await driver.create({ taskId: 'doc-xlsx', profile: 'office' });
    try {
      await placeFixture(sandbox, 'budget.xlsx', '预算.xlsx');
      const report = await runDocumentVerify({ sandbox, file: '预算.xlsx', kind: 'xlsx' });

      expect(report.infra).toBeUndefined();
      expect(report.ok).toBe(true);
      const sheets = report.checks.find((c) => c.name === 'verify.xlsx.sheets')!;
      expect(sheets.ok).toBe(true);
      expect(sheets.detail).toContain('预算明细');
      const errors = report.checks.find((c) => c.name === 'verify.xlsx.errors')!;
      expect(errors.ok).toBe(true);
      expect(errors.detail).toBe('没有公式错误值');
      expect(report.viewports[0]).toMatchObject(expectPng(report.viewports[0]!.screenshot));
    } finally {
      await sandbox.destroy();
    }
  }, 300_000);

  it('xlsx：包含首张工作表的完整使用区域，而不是当前选中的次表或打印范围', async () => {
    const sandbox = await driver.create({ taskId: 'doc-xlsx-first-sheet', profile: 'office' });
    try {
      await placeFixture(sandbox, 'first-sheet.xlsx', '两张表.xlsx');
      const report = await runDocumentVerify({ sandbox, file: '两张表.xlsx', kind: 'xlsx' });

      expect(report.infra).toBeUndefined();
      expect(report.ok).toBe(true);
      expect(report.checks[0]?.detail).toContain('完整首表、次表');
      const { width, height } = expectPng(report.viewports[0]?.screenshot);
      // 首表的实际区域为十列两行；其打印范围和打开时选中的次表都不具备这个宽高比。
      expect(width / height).toBeGreaterThan(6);
    } finally {
      await sandbox.destroy();
    }
  }, 300_000);

  it('坏文件：判定为打不开，不生成预览', async () => {
    const sandbox = await driver.create({ taskId: 'doc-broken', profile: 'office' });
    try {
      await placeFixture(sandbox, 'broken.docx', '坏文件.docx');
      const report = await runDocumentVerify({ sandbox, file: '坏文件.docx', kind: 'docx' });

      expect(report.ok).toBe(false);
      const parse = report.checks.find((c) => c.name === 'verify.docx.parse')!;
      expect(parse.ok).toBe(false);
      expect(parse.detail).toContain('打不开');
      // 结构不对就不再渲染
      expect(report.viewports).toHaveLength(0);
    } finally {
      await sandbox.destroy();
    }
  }, 120_000);

  it('xlsx 里带公式错误值时判失败（#REF!）', async () => {
    const sandbox = await driver.create({ taskId: 'doc-xlsx-err', profile: 'office' });
    try {
      // 夹具里有一个单元格是 #REF! 的工作簿（make-fixtures.mjs 生成）。
      await placeFixture(sandbox, 'broken-formula.xlsx', '坏公式.xlsx');
      const report = await runDocumentVerify({ sandbox, file: '坏公式.xlsx', kind: 'xlsx' });

      expect(report.ok).toBe(false);
      const errCheck = report.checks.find((c) => c.name === 'verify.xlsx.errors')!;
      expect(errCheck.ok).toBe(false);
      expect(errCheck.detail).toContain('#REF!');
    } finally {
      await sandbox.destroy();
    }
  }, 120_000);
});
