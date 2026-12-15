import { describe, expect, it } from 'vitest';
import {
  buildZip, crc32, findFilesOfKind, listDeliverables, matchTemplateByName, MAX_VERIFY_FILES, mergeDocumentReports, naturalCompare, normalizeChineseNumerals,
  unverifiedFilesCheck,
} from './deliverables.js';
import { LIMITS } from '@fcloud/shared';
import type { BrowserVerifyReport } from '../verify/report.js';

describe('多文件交付：排序与筛选', () => {
  it('中文数字按大小排：实验一 < 实验二 < 实验十 < 实验十二', () => {
    expect(normalizeChineseNumerals('实验十二')).toBe('实验12');
    expect(normalizeChineseNumerals('第二十章')).toBe('第20章');
    expect(['实验十二.docx', '实验二.docx', '实验十.docx', '实验一.docx'].sort(naturalCompare))
      .toEqual(['实验一.docx', '实验二.docx', '实验十.docx', '实验十二.docx']);
    expect(['周报10.docx', '周报2.docx'].sort(naturalCompare)).toEqual(['周报2.docx', '周报10.docx']);
  });

  it('findFilesOfKind：取全部同类文件，跳过锁文件 / 隐藏目录', () => {
    const files = ['b.docx', '~$b.docx', '.fcloud/x.docx', 'a.docx', 'a.xlsx', 'build.js'];
    expect(findFilesOfKind(files, 'docx')).toEqual(['a.docx', 'b.docx']);
  });

  it('listDeliverables：主类型在前，pdf / csv 等在后，脚本不算交付物', () => {
    const files = ['报告.pdf', '实验二.docx', '实验一.docx', 'build.mjs', 'data.csv', 'index.html'];
    const list = listDeliverables(files, 'docx').map((d) => d.file);
    expect(list.slice(0, 2)).toEqual(['实验一.docx', '实验二.docx']);
    expect([...list.slice(2)].sort()).toEqual(['data.csv', '报告.pdf']);
  });
});

describe('多文件交付：验收报告合并', () => {
  const okReport = (detail: string): BrowserVerifyReport => ({
    ok: true,
    checks: [{ name: 'verify.docx.parse', ok: true, detail }],
    viewports: [{ name: 'desktop', width: 10, height: 10, consoleErrors: [], failedRequests: [], overflowPx: 0, screenshot: new Uint8Array([1]) }],
    summary: 'ok',
  });

  it('单个文件原样返回，只给预览图标上文件名', () => {
    const merged = mergeDocumentReports([{ file: 'a.docx', report: okReport('能打开') }]);
    expect(merged.checks[0]?.detail).toBe('能打开');
    expect(merged.viewports[0]?.file).toBe('a.docx');
  });

  it('多个文件：每条检查注明文件名；有一个真失败 → 整体不通过', () => {
    const bad: BrowserVerifyReport = { ok: false, checks: [{ name: 'verify.docx.parse', ok: false, detail: 'Word 文件打不开' }], viewports: [], summary: 'x' };
    const merged = mergeDocumentReports([{ file: 'a.docx', report: okReport('能打开') }, { file: 'b.docx', report: bad }]);
    expect(merged.ok).toBe(false);
    expect(merged.checks.map((c) => c.detail)).toEqual(['a.docx：能打开', 'b.docx：Word 文件打不开']);
    expect(merged.summary).toContain('b.docx：Word 文件打不开');
  });

  it('多个文件全通过：总结写清文件数；只有渲染工具出错时按 infra 处理', () => {
    const all = mergeDocumentReports([{ file: 'a.docx', report: okReport('1') }, { file: 'b.docx', report: okReport('2') }]);
    expect(all).toMatchObject({ ok: true, summary: expect.stringContaining('2 个文件') });
    expect(all.viewports.map((v) => v.file)).toEqual(['a.docx', 'b.docx']);
    expect(all.infra).toBeUndefined();
    const infra: BrowserVerifyReport = { ok: true, infra: true, checks: [{ name: 'verify.infra', ok: false, detail: '没能生成预览图' }], viewports: [], summary: '' };
    const partial = mergeDocumentReports([{ file: 'a.docx', report: okReport('1') }, { file: 'b.docx', report: infra }]);
    expect(partial).toMatchObject({ ok: true, infra: true });
  });
});

describe('多文件交付：模板按文件名配对', () => {
  const tpls = ['/workspace/.fcloud/uploads/预习报告模板.docx', '/workspace/.fcloud/uploads/实验报告(模板).docx'];
  it('预习报告 ↔ 预习报告模板，实验报告 ↔ 实验报告模板', () => {
    expect(matchTemplateByName('/workspace/dist/实验一_预习报告.docx', tpls)).toBe(tpls[0]);
    expect(matchTemplateByName('/workspace/dist/实验三_实验报告.docx', tpls)).toBe(tpls[1]);
  });
  it('名字不像就返回 null', () => {
    expect(matchTemplateByName('/workspace/dist/周报.docx', tpls)).toBeNull();
  });
});

describe('多文件交付：zip', () => {
  it('crc32 与标准值一致', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('STORE zip：结构正确、UTF-8 中文名、内容可读回', () => {
    const a = new TextEncoder().encode('hello');
    const b = new Uint8Array([0, 1, 2, 255]);
    const zip = buildZip([{ name: '实验一.docx', data: a }, { name: 'b.bin', data: b }], new Date(2026, 11, 15, 10, 0, 0));
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    const eocd = zip.byteLength - 22;
    expect(view.getUint32(eocd, true)).toBe(0x06054b50);
    expect(view.getUint16(eocd + 10, true)).toBe(2);
    const cdOffset = view.getUint32(eocd + 16, true);
    expect(view.getUint32(cdOffset, true)).toBe(0x02014b50);
    // 第一条：名字、内容、flag
    const nameLen = view.getUint16(26, true);
    expect(view.getUint16(6, true) & 0x0800).toBe(0x0800);
    expect(new TextDecoder().decode(zip.subarray(30, 30 + nameLen))).toBe('实验一.docx');
    expect(new TextDecoder().decode(zip.subarray(30 + nameLen, 30 + nameLen + 5))).toBe('hello');
    expect(view.getUint32(14, true)).toBe(crc32(a));
  });
});

describe('unverifiedFilesCheck（3.14.2）', () => {
  it('没有超出时不加说明', () => {
    expect(unverifiedFilesCheck(['a.docx', 'b.docx'], 2)).toBeUndefined();
  });
  it('超出时是一条通过项，写明多少个没验、是哪些', () => {
    const files = Array.from({ length: 12 }, (_, i) => `报告${i + 1}.docx`);
    const check = unverifiedFilesCheck(files, MAX_VERIFY_FILES);
    expect(check?.ok).toBe(true);
    expect(check?.name).toBe('verify.files.unverified');
    expect(check?.detail).toBe(`另有 4 个文件没有逐个验收（每个任务最多验收 ${MAX_VERIFY_FILES} 个）：报告9.docx、报告10.docx、报告11.docx 等 4 个`);
  });
  it('上限和「一个任务最多交付几个文件」是同一个数', () => {
    expect(MAX_VERIFY_FILES).toBe(LIMITS.maxDeliverableFiles);
    expect(LIMITS.maxDeliverableFiles).toBe(8);
  });
});
