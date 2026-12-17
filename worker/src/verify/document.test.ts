// Office 文档验收（issue #44）的单元测试。
//
// 覆盖三块纯逻辑（不需要沙箱 / LibreOffice）：
//   1. 解析脚本输出的 JSON → 结构化结果（含坏输入）
//   2. 结构化结果 → checks 文案（人话，不铺原始输出）
//   3. 文件名白名单与路径校验（安全边界）
// 沙箱里真正跑 unzip / soffice 的部分放在 document.int.test.ts（需要 docker）。
import { describe, expect, it } from 'vitest';
import {
  checksForDocx,
  checksForXlsx,
  parseProbeOutput,
  resolveDocumentPath, isPdf, PREVIEW_PDF_MAX_BYTES, PREVIEW_PDF_MAX_PAGES } from './document.js';

describe('parseProbeOutput', () => {
  it('docx：正常输出解析出段落与表格数', () => {
    expect(parseProbeOutput('{"paragraphs":12,"tables":2}', 'docx')).toEqual({ paragraphs: 12, tables: 2, narrow: [] });
  });

  it('docx：脚本报错时原样带出错误信息', () => {
    expect(parseProbeOutput('{"error":"不是有效的 docx（缺少 word/document.xml）"}', 'docx')).toEqual({
      error: '不是有效的 docx（缺少 word/document.xml）',
    });
  });

  it('xlsx：工作表、单元格数与错误值', () => {
    const out = parseProbeOutput('{"sheets":["预算明细","汇总"],"cells":48,"errors":"#REF!,#DIV/0!"}', 'xlsx');
    expect(out.sheets).toEqual(['预算明细', '汇总']);
    expect(out.cells).toBe(48);
    expect(out.errors).toEqual(['#REF!', '#DIV/0!']);
  });

  it('xlsx：没有错误值时 errors 是空数组', () => {
    expect(parseProbeOutput('{"sheets":["Sheet1"],"cells":10,"errors":""}', 'xlsx').errors).toEqual([]);
  });

  it('多行输出只取最后一行（脚本可能带警告）', () => {
    expect(parseProbeOutput('warning: something\n{"paragraphs":3,"tables":0}', 'docx')).toEqual({
      paragraphs: 3,
      tables: 0,
      narrow: [],
    });
  });

  it('坏 JSON / 空输出当成解析失败', () => {
    expect(parseProbeOutput('not json', 'docx')).toEqual({ error: '解析结果不是合法 JSON' });
    expect(parseProbeOutput('', 'docx')).toEqual({ error: '解析脚本没有输出' });
  });

  it('字段类型不对时回落到 0，不抛错', () => {
    expect(parseProbeOutput('{"paragraphs":"很多","tables":null}', 'docx')).toEqual({ paragraphs: 0, tables: 0, narrow: [] });
  });
});

describe('checksForDocx', () => {
  it('有段落就通过，并说明段落 / 表格数', () => {
    const checks = checksForDocx({ paragraphs: 12, tables: 2 });
    expect(checks).toHaveLength(2);
    expect(checks[0]!.ok).toBe(true);
    expect(checks[1]).toMatchObject({ name: 'verify.docx.tables', ok: true });
    expect(checks[0]!.detail).toContain('12 个段落');
    expect(checks[0]!.detail).toContain('2 个表格');
  });

  it('空文档判失败，文案是人话', () => {
    const checks = checksForDocx({ paragraphs: 0, tables: 0 });
    expect(checks[0]!.ok).toBe(false);
    expect(checks[0]!.detail).toContain('没有任何段落');
  });

  it('3.24：表格窄得离谱 → 判失败，告诉 agent 单位和怎么改（线上实验报告：整张表 1.2 cm 宽）', () => {
    const parsed = parseProbeOutput('{"paragraphs":233,"tables":4,"narrow":"2:741,3:661,4:672"}', 'docx');
    expect(parsed.narrow).toEqual([{ index: 2, width: 741 }, { index: 3, width: 661 }, { index: 4, width: 672 }]);
    const checks = checksForDocx(parsed);
    const tables = checks.find((c) => c.name === 'verify.docx.tables')!;
    expect(tables.ok).toBe(false);
    expect(tables.detail).toContain('3 个表格');
    expect(tables.detail).toContain('第 2 个表格总宽 1.3 cm');
    // 3.24.1：改法必须是「用 template.mjs 的 insert table 重建」，不能再教模型去手改 XML
    // （线上就是按旧提示去放大 tblW / gridCol，把整轮时间花在手拼 XML 上）。
    expect(tables.detail).toContain('table');
    expect(tables.detail).toContain('insertAfter');
    expect(tables.detail).toContain('不带 like');
    expect(tables.detail).toContain('不要手写');
    expect(tables.detail).not.toContain('按比例放大');
  });

  it('没有表格时不出表格检查', () => {
    expect(checksForDocx({ paragraphs: 5, tables: 0, narrow: [] })).toHaveLength(1);
  });

  it('解析失败时给出打不开的原因', () => {
    const checks = checksForDocx({ error: '不是有效的 docx' });
    expect(checks[0]!.ok).toBe(false);
    expect(checks[0]!.detail).toBe('Word 文件打不开：不是有效的 docx');
  });
});

describe('checksForXlsx', () => {
  it('有工作表且有单元格、无错误值：两条都通过', () => {
    const checks = checksForXlsx({ sheets: ['预算明细'], cells: 48, errors: [] });
    expect(checks.map((c) => c.ok)).toEqual([true, true]);
    expect(checks[1]!.detail).toBe('没有公式错误值');
  });

  it('空表判失败', () => {
    const checks = checksForXlsx({ sheets: ['Sheet1'], cells: 0, errors: [] });
    expect(checks[0]!.ok).toBe(false);
    expect(checks[0]!.detail).toContain('是空的');
  });

  it('没有工作表判失败', () => {
    const checks = checksForXlsx({ sheets: [], cells: 0, errors: [] });
    expect(checks[0]!.ok).toBe(false);
    expect(checks[0]!.detail).toBe('Excel 文件里没有工作表');
  });

  it('有公式错误值判失败，并列出前几个', () => {
    const checks = checksForXlsx({ sheets: ['Sheet1'], cells: 10, errors: ['#REF!', '#DIV/0!'] });
    const errorCheck = checks.find((c) => c.name === 'verify.xlsx.errors')!;
    expect(errorCheck.ok).toBe(false);
    expect(errorCheck.detail).toContain('#REF!');
    expect(errorCheck.detail).toContain('#DIV/0!');
  });

  it('工作表超过 3 个时摘要省略号', () => {
    const checks = checksForXlsx({ sheets: ['A', 'B', 'C', 'D'], cells: 10, errors: [] });
    expect(checks[0]!.detail).toContain('…');
  });
});

describe('resolveDocumentPath（安全边界）', () => {
  it('正常中英文文件名可以解析成 /workspace/dist 下的绝对路径', () => {
    expect(resolveDocumentPath('/workspace/dist', '周报 2024.docx')).toBe('/workspace/dist/周报 2024.docx');
    expect(resolveDocumentPath('/workspace/dist', 'monthly-budget(1).xlsx')).toBe(
      '/workspace/dist/monthly-budget(1).xlsx',
    );
  });

  it.each([
    ['带分号', 'a;rm -rf /.docx'],
    ['带反引号', 'a`whoami`.docx'],
    ['带 $()', 'a$(id).docx'],
    ['带换行', 'a\nb.docx'],
    ['带单引号', "a'b.docx"],
    ['带双引号', 'a"b.docx'],
    ['带竖线', 'a|b.docx'],
    ['带 &', 'a&b.docx'],
  ])('拒绝%s的文件名', (_label, name) => {
    expect(() => resolveDocumentPath('/workspace/dist', name)).toThrow(/不支持的字符/);
  });

  it('空文件名被拒绝', () => {
    expect(() => resolveDocumentPath('/workspace/dist', '   ')).toThrow(/不支持的字符/);
  });

  it('试图用 ../ 逃出工作区被拒绝', () => {
    expect(() => resolveDocumentPath('/workspace/dist', '../../etc/passwd')).toThrow();
  });

  it('绝对路径越界被拒绝', () => {
    expect(() => resolveDocumentPath('/workspace/dist', '/etc/passwd')).toThrow();
  });
});

describe('整份 PDF 预览（3.15.0）', () => {
  it('isPdf 只认 %PDF- 文件头', () => {
    expect(isPdf(new TextEncoder().encode('%PDF-1.7\n...'))).toBe(true);
    expect(isPdf(new TextEncoder().encode('<html>'))).toBe(false);
    expect(isPdf(new Uint8Array(0))).toBe(false);
  });
  it('预览 PDF 的页数和大小有上限', () => {
    expect(PREVIEW_PDF_MAX_PAGES).toBe(60);
    expect(PREVIEW_PDF_MAX_BYTES).toBe(25 * 1024 * 1024);
  });
});
