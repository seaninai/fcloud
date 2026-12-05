// 生成集成测试夹具（一次性的开发脚本，产物提交进仓库，运行本身不需要它）。
// 用法：在装了 docx / exceljs 的环境里 `node make-fixtures.mjs`，输出到同目录 fixtures/。
import { Document, Packer, Paragraph, HeadingLevel, Table, TableRow, TableCell } from 'docx';
import ExcelJS from 'exceljs';
import { mkdirSync, writeFileSync } from 'node:fs';

mkdirSync('fixtures', { recursive: true });

// ---- Word：一份带标题层级、正文与表格的周报 ----
const doc = new Document({
  sections: [{
    children: [
      new Paragraph({ text: '本周周报', heading: HeadingLevel.TITLE }),
      new Paragraph({ text: '一、本周进展', heading: HeadingLevel.HEADING_1 }),
      new Paragraph('完成了登录模块的改造，覆盖 12 个用例。'),
      new Paragraph('修复了 3 个线上问题。'),
      new Paragraph({ text: '二、数据', heading: HeadingLevel.HEADING_1 }),
      new Table({
        rows: [
          new TableRow({ children: [new TableCell({ children: [new Paragraph('指标')] }), new TableCell({ children: [new Paragraph('数值')] })] }),
          new TableRow({ children: [new TableCell({ children: [new Paragraph('发布次数')] }), new TableCell({ children: [new Paragraph('4')] })] }),
        ],
      }),
      new Paragraph({ text: '三、下周计划', heading: HeadingLevel.HEADING_1 }),
      new Paragraph('推进导出功能。'),
    ],
  }],
});
writeFileSync('fixtures/weekly.docx', await Packer.toBuffer(doc));

// ---- Excel：带表头、冻结首行、列宽与公式的预算表 ----
const wb = new ExcelJS.Workbook();
const ws = wb.addWorksheet('预算明细');
ws.columns = [
  { header: '项目', key: 'item', width: 18 },
  { header: '预算', key: 'budget', width: 14 },
  { header: '实际', key: 'actual', width: 14 },
];
for (let i = 1; i <= 10; i++) ws.addRow({ item: '项目' + i, budget: i * 1000, actual: i * 900 });
ws.addRow({ item: '合计', budget: { formula: 'SUM(B2:B11)' }, actual: { formula: 'SUM(C2:C11)' } });
ws.getRow(1).font = { bold: true };
ws.views = [{ state: 'frozen', ySplit: 1 }];
await wb.xlsx.writeFile('fixtures/budget.xlsx');

// ---- Excel 首表预览：首张工作表宽，打印范围很窄，打开时选中第二张 ----
const previewWb = new ExcelJS.Workbook();
const firstSheet = previewWb.addWorksheet('完整首表');
firstSheet.pageSetup.printArea = 'A1:B3';
for (let column = 1; column <= 10; column++) {
  firstSheet.getColumn(column).width = 16;
  firstSheet.getCell(1, column).value = `指 标 ${column}`;
  firstSheet.getCell(2, column).value = column * 100;
}
const activeSheet = previewWb.addWorksheet('次表');
activeSheet.getCell('A1').value = '这是打开时选中的次表';
for (let row = 2; row <= 24; row++) activeSheet.getCell(row, 1).value = row;
previewWb.views = [{ activeTab: 1, firstSheet: 0 }];
await previewWb.xlsx.writeFile('fixtures/first-sheet.xlsx');

// ---- 坏文件：不是合法 zip，用来验证「打不开」判定 ----
writeFileSync('fixtures/broken.docx', 'not a zip at all');

// ---- 带公式错误值的工作簿：验证 #REF! 检出 ----
const badWb = new ExcelJS.Workbook();
const badWs = badWb.addWorksheet('Sheet1');
badWs.addRow(['项目', '数值']);
badWs.addRow(['A', 1]);
badWs.addRow(['B', '#REF!']);
await badWb.xlsx.writeFile('fixtures/broken-formula.xlsx');

console.log('fixtures 已生成到 ./fixtures');
