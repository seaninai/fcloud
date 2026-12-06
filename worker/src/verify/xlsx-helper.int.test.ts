// xlsx 生成器（/opt/xlsx/build.mjs）的真 Docker 集成测试。
//
// 覆盖：JSON spec → exceljs 工作簿（公式 / 合计 / 条件格式 / 冻结）→ 图表 OOXML 注入 →
// runDocumentVerify（工作表 / 公式错误 / LibreOffice 预览）。
// 这些行为依赖镜像里的 exceljs、LibreOffice Calc、poppler，单测覆盖不到。
//
// 运行：SANDBOX_INT_TEST=1 SANDBOX_TEST_IMAGE=<镜像> \
//         npm run -w worker test:int -- src/verify/xlsx-helper.int.test.ts
import { describe, expect, it } from 'vitest';
import type { Sandbox } from '@fcloud/shared';
import { DockerSandboxDriver } from '../sandbox/docker.js';
import { runDocumentVerify } from './document.js';

const IMAGE = process.env.SANDBOX_TEST_IMAGE ?? 'fcloud-sandbox:local';
const runnable = process.env.SANDBOX_INT_TEST === '1';

const SPEC = {
  theme: { accent: '1F4E79' },
  sheets: [
    {
      name: '销售明细',
      title: '2026 年 11 月销售明细',
      columns: [
        { header: '日期', format: 'date', width: 12 },
        { header: '区域', width: 10 },
        { header: '数量', format: 'int' },
        { header: '单价', format: 'currency' },
        { header: '金额', format: 'currency', formula: '={数量}*{单价}' },
      ],
      rows: [
        ['2026-11-01', '华东', 12, 1280, null],
        ['2026-11-02', '华南', 80, 248, null],
        ['2026-11-03', '华北', 25, 860, null],
        ['2026-11-04', '西南', 8, 1298, null],
        ['2026-11-05', '华东', 30, 849, null],
        ['2026-11-06', '华南', 15, 1259, null],
        ['2026-11-07', '华北', 200, 229, null],
        ['2026-11-08', '西南', 22, 826, null],
        ['2026-11-09', '华东', 180, 232, null],
        ['2026-11-10', '华南', 28, 858, null],
        ['2026-11-11', '华北', 10, 1298, null],
        ['2026-11-12', '西南', 60, 256, null],
      ],
      totals: { label: '合计', formulas: { 数量: '=SUM({数量})', 金额: '=SUM({金额})' } },
    },
    {
      name: '区域汇总',
      title: '区域销售汇总',
      columns: [
        { header: '区域', width: 10 },
        {
          header: '销售额',
          format: 'currency',
          formula: "=SUMIF('销售明细'!$B$3:$B$14,$A{row},'销售明细'!$E$3:$E$14)",
        },
        {
          header: '销量',
          format: 'int',
          formula: "=SUMIF('销售明细'!$B$3:$B$14,$A{row},'销售明细'!$C$3:$C$14)",
        },
      ],
      rows: [['华东', null, null], ['华南', null, null], ['华北', null, null], ['西南', null, null]],
      rules: [{ range: 'B3:B6', formula: '$B3<50000', fontColor: 'C00000' }],
    },
    {
      name: '总览',
      columns: [
        { header: '指标', width: 14 },
        { header: '数值', format: 'currency', formula: "=SUM('销售明细'!$E$3:$E$14)" },
      ],
      rows: [['总销售额', null]],
    },
  ],
  charts: [
    {
      sheet: '区域汇总',
      type: 'bar',
      title: '各区域销售额',
      categories: 'A{first}:A{last}',
      series: [{ name: '销售额', values: 'B{first}:B{last}' }],
      anchor: 'E2',
    },
  ],
};

async function execText(sandbox: Sandbox, command: string) {
  const res = await sandbox.exec(command, { cwd: '/workspace', timeoutMs: 60_000 });
  return { ...res, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

describe.runIf(runnable)('xlsx 生成器（真 Docker 沙箱）', () => {
  const driver = new DockerSandboxDriver({ image: IMAGE, namePrefix: 'fcloud-xlsx-int' });

  it('3 个工作表 + 公式/合计/条件格式 + 柱状图：结构正确且验收通过', async () => {
    const sandbox = await driver.create({ taskId: `xlsx-int-${Date.now()}`, profile: 'office' });
    try {
      await sandbox.exec('mkdir -p /workspace/dist', { timeoutMs: 30_000 });
      await sandbox.writeFile('/workspace/sheet.json', JSON.stringify(SPEC));
      const gen = await sandbox.exec(
        'node /opt/xlsx/build.mjs /workspace/sheet.json "/workspace/dist/月度销售报表.xlsx"',
        { cwd: '/workspace', timeoutMs: 120_000 },
      );
      expect(gen.exitCode, gen.stderr).toBe(0);
      const output = JSON.parse(gen.stdout.trim().split('\n').at(-1) ?? '{}');
      expect(output).toMatchObject({ ok: true, sheets: 3, rows: 17, charts: 1 });

      // 图表 OOXML 真的注入了，而不是只在 JSON 里写了个 charts 数量。
      const parts = await execText(sandbox, 'unzip -Z1 "/workspace/dist/月度销售报表.xlsx"');
      expect(parts.stdout).toContain('xl/charts/chart1.xml');
      expect(parts.stdout).toContain('xl/drawings/drawing1.xml');
      expect(parts.stdout).toContain('xl/worksheets/_rels/sheet2.xml.rels');

      const chart = await execText(
        sandbox,
        'unzip -p "/workspace/dist/月度销售报表.xlsx" xl/charts/chart1.xml',
      );
      // {first}/{last} 解析成区域汇总的数据行（标题行 1 + 表头行 2 + 数据 3–6）。
      // 引号在 XML 里是 &apos;，这里只断言区域部分。
      expect(chart.stdout).toContain('!$A$3:$A$6');
      expect(chart.stdout).toContain('!$B$3:$B$6');

      const sheet2 = await execText(
        sandbox,
        'unzip -p "/workspace/dist/月度销售报表.xlsx" xl/worksheets/sheet2.xml',
      );
      // 真实公式（不是写死值）与条件格式都在
      expect(sheet2.stdout).toContain('SUMIF');
      expect(sheet2.stdout).toContain('conditionalFormatting');
      const sheet1 = await execText(
        sandbox,
        'unzip -p "/workspace/dist/月度销售报表.xlsx" xl/worksheets/sheet1.xml',
      );
      expect(sheet1.stdout).toContain('<f>');
      expect(sheet1.stdout).toContain('ySplit="2"');

      const report = await runDocumentVerify({ sandbox, file: '月度销售报表.xlsx', kind: 'xlsx', timeoutMs: 180_000 });
      expect(report.infra).toBeUndefined();
      expect(report.ok, report.checks.map((c) => `${c.name}: ${c.detail}`).join('\n')).toBe(true);
      const sheets = report.checks.find((c) => c.name === 'verify.xlsx.sheets')!;
      expect(sheets.detail).toContain('销售明细');
      expect(sheets.detail).toContain('区域汇总');
      expect(report.checks.find((c) => c.name === 'verify.xlsx.errors')?.ok).toBe(true);
      const png = Buffer.from(report.viewports[0]!.screenshot!);
      expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      expect(png.readUInt32BE(16)).toBe(1200);
    } finally {
      await sandbox.destroy();
    }
  }, 300_000);

  it('折线图：多系列有线条、不显示数值标签（4 条线 × 12 个月不糊）', async () => {
    const sandbox = await driver.create({ taskId: `xlsx-line-${Date.now()}`, profile: 'office' });
    try {
      await sandbox.exec('mkdir -p /workspace/dist', { timeoutMs: 30_000 });
      const spec = {
        sheets: [{
          name: '趋势',
          columns: [
            { header: '月份' },
            { header: '研发', format: 'currency' },
            { header: '市场', format: 'currency' },
          ],
          rows: [['1 月', 100000, 200000], ['2 月', 120000, 210000], ['3 月', 130000, 220000]],
        }],
        charts: [{
          sheet: '趋势',
          type: 'line',
          title: '月度趋势',
          categories: 'A{first}:A{last}',
          series: [
            { name: '研发', values: 'B{first}:B{last}' },
            { name: '市场', values: 'C{first}:C{last}' },
          ],
          anchor: 'E2',
        }],
      };
      await sandbox.writeFile('/workspace/sheet.json', JSON.stringify(spec));
      const gen = await sandbox.exec(
        'node /opt/xlsx/build.mjs /workspace/sheet.json "/workspace/dist/趋势.xlsx"',
        { cwd: '/workspace', timeoutMs: 120_000 },
      );
      expect(gen.exitCode, gen.stderr).toBe(0);
      const chart = await execText(sandbox, 'unzip -p "/workspace/dist/趋势.xlsx" xl/charts/chart1.xml');
      expect(chart.stdout).toContain('<c:lineChart>');
      // 折线系列必须有线宽（w=28575），不能套柱状图的 noFill，否则只剩散点
      expect(chart.stdout).toContain('w="28575"');
      expect(chart.stdout).not.toContain('<c:showVal val="1"/>');
      // invertIfNegative 是 CT_BarSer 专属；折线带上它 Excel 可能提示修复
      expect(chart.stdout).not.toContain('invertIfNegative');
    } finally {
      await sandbox.destroy();
    }
  }, 120_000);

  it('饼图：用 varyColors 分片，不写柱状图的 invertIfNegative', async () => {
    const sandbox = await driver.create({ taskId: `xlsx-pie-${Date.now()}`, profile: 'office' });
    try {
      await sandbox.exec('mkdir -p /workspace/dist', { timeoutMs: 30_000 });
      const spec = {
        sheets: [{
          name: '占比',
          columns: [{ header: '渠道' }, { header: '占比', format: 'percent' }],
          rows: [['直营', 0.62], ['经销', 0.28], ['线上', 0.1]],
        }],
        charts: [{
          sheet: '占比',
          type: 'pie',
          title: '渠道占比',
          categories: 'A{first}:A{last}',
          series: [{ name: '占比', values: 'B{first}:B{last}' }],
          anchor: 'D2',
        }],
      };
      await sandbox.writeFile('/workspace/sheet.json', JSON.stringify(spec));
      const gen = await sandbox.exec(
        'node /opt/xlsx/build.mjs /workspace/sheet.json "/workspace/dist/占比.xlsx"',
        { cwd: '/workspace', timeoutMs: 120_000 },
      );
      expect(gen.exitCode, gen.stderr).toBe(0);
      const chart = await execText(sandbox, 'unzip -p "/workspace/dist/占比.xlsx" xl/charts/chart1.xml');
      expect(chart.stdout).toContain('<c:pieChart>');
      expect(chart.stdout).toContain('<c:varyColors val="1"/>');
      expect(chart.stdout).not.toContain('invertIfNegative');
      expect(chart.stdout).not.toContain('<c:axId');
    } finally {
      await sandbox.destroy();
    }
  }, 120_000);

  it('工作表名越界 / 非法字符 / 大小写重复：返回 ok:false，不抛未捕获异常', async () => {
    const sandbox = await driver.create({ taskId: `xlsx-name-${Date.now()}`, profile: 'office' });
    try {
      await sandbox.exec('mkdir -p /workspace/dist', { timeoutMs: 30_000 });
      const base = (name: string) => ({
        sheets: [{ name, columns: [{ header: '项目' }], rows: [['A']] }],
      });
      const cases: Array<[string, unknown]> = [
        ['32 字符', base('名'.repeat(32))],
        ['非法字符', base('Bad[Name]')],
        ['保留名', base('History')],
        ['大小写重复', { sheets: [
          { name: 'Data', columns: [{ header: '项目' }], rows: [['A']] },
          { name: 'data', columns: [{ header: '项目' }], rows: [['B']] },
        ] }],
      ];
      for (const [label, spec] of cases) {
        await sandbox.writeFile('/workspace/sheet.json', JSON.stringify(spec));
        const gen = await sandbox.exec(
          'node /opt/xlsx/build.mjs /workspace/sheet.json "/workspace/dist/坏名字.xlsx"',
          { cwd: '/workspace', timeoutMs: 60_000 },
        );
        expect(gen.exitCode, label).toBe(1);
        const output = JSON.parse(gen.stdout.trim().split('\n').at(-1) ?? '{}');
        expect(output.ok, label).toBe(false);
        expect(typeof output.error, label).toBe('string');
      }
    } finally {
      await sandbox.destroy();
    }
  }, 120_000);

  it('fallback：gen.cjs 用绝对路径 require exceljs 可用（ESM 不读 NODE_PATH）', async () => {
    const sandbox = await driver.create({ taskId: `xlsx-cjs-${Date.now()}`, profile: 'office' });
    try {
      await sandbox.writeFile(
        '/workspace/gen.cjs',
        "const ExcelJS = require('/opt/xlsx/node_modules/exceljs');\n"
        + 'const wb = new ExcelJS.Workbook();\n'
        + 'console.log(typeof wb.addWorksheet);\n',
      );
      const res = await sandbox.exec('node /workspace/gen.cjs', { cwd: '/workspace', timeoutMs: 60_000 });
      expect(res.exitCode, res.stderr).toBe(0);
      expect(res.stdout).toContain('function');
    } finally {
      await sandbox.destroy();
    }
  }, 120_000);

  it('计算后的公式错误值会被验收抓到（=1/0，静态 XML 里看不到）', async () => {
    const sandbox = await driver.create({ taskId: `xlsx-calc-${Date.now()}`, profile: 'office' });
    try {
      await sandbox.exec('mkdir -p /workspace/dist', { timeoutMs: 30_000 });
      const spec = {
        sheets: [{
          name: '错误示例',
          columns: [
            { header: '项目' },
            { header: '结果', format: 'number' },
          ],
          rows: [['除法', '=1/0']],
        }],
      };
      await sandbox.writeFile('/workspace/sheet.json', JSON.stringify(spec));
      const gen = await sandbox.exec(
        'node /opt/xlsx/build.mjs /workspace/sheet.json "/workspace/dist/错误示例.xlsx"',
        { cwd: '/workspace', timeoutMs: 120_000 },
      );
      expect(gen.exitCode, gen.stderr).toBe(0);
      const report = await runDocumentVerify({ sandbox, file: '错误示例.xlsx', kind: 'xlsx', timeoutMs: 180_000 });
      expect(report.ok).toBe(false);
      const calc = report.checks.find((c) => c.name === 'verify.xlsx.errors.calc');
      expect(calc?.ok).toBe(false);
      expect(calc?.detail).toContain('#DIV/0!');
    } finally {
      await sandbox.destroy();
    }
  }, 300_000);

  it('spec 不合法时返回 ok:false 和可读错误，不产出文件', async () => {
    const sandbox = await driver.create({ taskId: `xlsx-bad-${Date.now()}`, profile: 'office' });
    try {
      await sandbox.exec('mkdir -p /workspace/dist', { timeoutMs: 30_000 });
      await sandbox.writeFile('/workspace/sheet.json', JSON.stringify({ sheets: [] }));
      const gen = await sandbox.exec(
        'node /opt/xlsx/build.mjs /workspace/sheet.json "/workspace/dist/坏.xlsx"',
        { cwd: '/workspace', timeoutMs: 60_000 },
      );
      expect(gen.exitCode).toBe(1);
      const output = JSON.parse(gen.stdout.trim().split('\n').at(-1) ?? '{}');
      expect(output.ok).toBe(false);
      expect(output.error).toContain('sheets');
      const exists = await sandbox.exec('test -e "/workspace/dist/坏.xlsx"', { timeoutMs: 10_000 });
      expect(exists.exitCode).not.toBe(0);
    } finally {
      await sandbox.destroy();
    }
  }, 120_000);
});
