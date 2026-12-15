import { describe, expect, it, vi } from 'vitest';
import {
  hasTemplatePages, pickTemplateForCheck, prepareTemplates, runTemplateCheck, TEMPLATE_CHECK_NAME,
  templateKind, templatePromptSection, type TemplatePrep,
} from './template-prep.js';

const staged = (name: string) => ({ path: `.fcloud/uploads/${name}`, name, size: 10, contentType: 'application/octet-stream' });
const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: '', durationMs: 1 });

describe('照模板做（3.11.0）', () => {
  it('templateKind：Office / PDF / 旧格式识别，图片等返回 null', () => {
    expect(templateKind('报告.DOCX')).toBe('docx');
    expect(templateKind('a.potx')).toBe('pptx');
    expect(templateKind('a.xlsx')).toBe('xlsx');
    expect(templateKind('a.pdf')).toBe('pdf');
    expect(templateKind('a.doc')).toBe('legacy');
    expect(templateKind('a.png')).toBeNull();
  });

  it('prepareTemplates：只处理 Office/PDF，文件名走环境变量，结果转成相对路径', async () => {
    const exec = vi.fn(async (_cmd: string, opts?: { env?: Record<string, string> }) => ok(JSON.stringify({
      pages: [`${opts!.env!.FCLOUD_FILE}.pages/page-1.png`], total: 3, format: `${opts!.env!.FCLOUD_FILE}.format.md`,
    })));
    const preps = await prepareTemplates({ sandbox: { exec }, staged: [staged('logo.png'), staged('预习报告 "x".docx')], warn: vi.fn() });
    expect(exec).toHaveBeenCalledTimes(1);
    const [cmd, opts] = exec.mock.calls[0]!;
    expect(cmd).not.toContain('预习报告');
    expect(opts!.env!.FCLOUD_FILE).toBe('/workspace/.fcloud/uploads/预习报告 "x".docx');
    expect(preps).toEqual([{
      path: '.fcloud/uploads/预习报告 "x".docx', kind: 'docx',
      pages: ['.fcloud/uploads/预习报告 "x".docx.pages/page-1.png'], totalPages: 3,
      formatPath: '.fcloud/uploads/预习报告 "x".docx.format.md',
    }]);
    expect(hasTemplatePages(preps)).toBe(true);
  });

  it('prepareTemplates：工具缺失 / 输出坏掉只告警，不抛错', async () => {
    const warn = vi.fn();
    const exec = vi.fn()
      .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'Cannot find module /opt/office/template.mjs', durationMs: 1 })
      .mockResolvedValueOnce(ok('not json'));
    const preps = await prepareTemplates({ sandbox: { exec }, staged: [staged('a.docx'), staged('b.pptx')], warn });
    expect(preps).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  const docxPrep: TemplatePrep = { path: '.fcloud/uploads/t.docx', kind: 'docx', pages: ['.fcloud/uploads/t.docx.pages/page-1.png'], totalPages: 2, formatPath: '.fcloud/uploads/t.docx.format.md' };

  it('提示词：同类型任务要求在原文件上 edit；其他类型只要求照版式；没有模板为空', () => {
    expect(templatePromptSection([], 'docx')).toBe('');
    const docx = templatePromptSection([docxPrep], 'docx');
    expect(docx).toContain('view_image');
    expect(docx).toContain('template.mjs edit .fcloud/uploads/t.docx');
    expect(docx).toContain('不要从零生成');
    expect(docx).toContain('需要填写的位置');
    expect(docx).toContain('不要读 template.mjs 源码');
    const site = templatePromptSection([docxPrep], 'site');
    expect(site).not.toContain('template.mjs edit');
    expect(site).toContain('照着页面图里的版式');
  });

  it('pickTemplateForCheck：优先用 edit 留下的标记；否则同类型唯一 + 提到模板/格式', async () => {
    const marker = { readFile: vi.fn(async () => new TextEncoder().encode(JSON.stringify({ template: '/workspace/.fcloud/uploads/m.docx' }))) };
    expect(await pickTemplateForCheck({ sandbox: marker, preps: [], taskType: 'docx', prompt: 'x', output: 'o' })).toBe('/workspace/.fcloud/uploads/m.docx');
    const none = { readFile: vi.fn(async () => { throw new Error('ENOENT'); }) };
    expect(await pickTemplateForCheck({ sandbox: none, preps: [docxPrep], taskType: 'docx', prompt: '按这个模板写实验报告', output: 'o' })).toBe('/workspace/.fcloud/uploads/t.docx');
    expect(await pickTemplateForCheck({ sandbox: none, preps: [docxPrep], taskType: 'docx', prompt: '总结这份资料', output: 'o' })).toBeNull();
    expect(await pickTemplateForCheck({ sandbox: none, preps: [docxPrep], taskType: 'site', prompt: '按模板', output: 'o' })).toBeNull();
  });

  it('runTemplateCheck：blocking → 不通过并提示在模板上改；只有小差异 → 通过；工具出错 → null', async () => {
    const readFile = vi.fn(async () => { throw new Error('ENOENT'); });
    const base = { preps: [docxPrep], taskType: 'docx', prompt: '照模板做', output: '/workspace/dist/r.docx' };
    const bad = await runTemplateCheck({ ...base, sandbox: { readFile, exec: vi.fn(async () => ok(JSON.stringify({ issues: [{ level: 'blocking', msg: '页边距不同' }, { level: 'minor', msg: '字体' }] }))) } });
    expect(bad).toMatchObject({ name: TEMPLATE_CHECK_NAME, ok: false });
    expect(bad!.detail).toContain('页边距不同');
    expect(bad!.detail).toContain('template.mjs edit');
    const good = await runTemplateCheck({ ...base, sandbox: { readFile, exec: vi.fn(async () => ok(JSON.stringify({ issues: [{ level: 'minor', msg: '字体' }] }))) } });
    expect(good).toMatchObject({ name: TEMPLATE_CHECK_NAME, ok: true });
    const broken = await runTemplateCheck({ ...base, sandbox: { readFile, exec: vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: 'x', durationMs: 1 })) } });
    expect(broken).toBeNull();
  });
});
