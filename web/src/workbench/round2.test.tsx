import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recentTemplates, rememberTemplate, searchTemplates, templatesOf } from './templates.js';
import { AssistantText, UserBubble } from './panels.js';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  localStorage.clear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe('模板搜索与最近使用（2.9.0）', () => {
  it('文档 / 表格各有 7 个模板', () => {
    expect(templatesOf('docx')).toHaveLength(7);
    expect(templatesOf('xlsx')).toHaveLength(7);
  });

  it('按中英文名称和简介搜索，多个词需全部命中', () => {
    expect(searchTemplates('简历').map((t) => t.id)).toEqual(['doc-resume']);
    expect(searchTemplates('okr').map((t) => t.id)).toContain('xls-okr');
    expect(searchTemplates('周报 甘特')).toEqual([]);
    expect(searchTemplates('   ')).toEqual([]);
  });

  it('最近使用：新的在前、去重、最多 8 个，忽略已下线的 id', () => {
    localStorage.setItem('fcloud.recentTemplates', JSON.stringify(['gone-template']));
    expect(recentTemplates()).toEqual([]);
    for (const id of ['doc-weekly', 'xls-okr', 'doc-weekly']) rememberTemplate(id);
    expect(recentTemplates().map((t) => t.id)).toEqual(['doc-weekly', 'xls-okr']);
    for (const t of templatesOf('site').slice(0, 10)) rememberTemplate(t.id);
    expect(recentTemplates()).toHaveLength(8);
  });
});

describe('编辑重发 / 重新生成（2.9.0）', () => {
  const setValue = async (el: HTMLTextAreaElement, value: string): Promise<void> => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  it('编辑后 Enter 重新发送，成功后退出编辑态；没给 onEdit 就没有编辑按钮', async () => {
    const onEdit = vi.fn(async () => true);
    await act(async () => root.render(<UserBubble text="做一个咖啡馆网站" onEdit={onEdit} />));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="编辑这条消息"]')!.click());
    const area = host.querySelector<HTMLTextAreaElement>('textarea')!;
    expect(area.value).toBe('做一个咖啡馆网站');
    await setValue(area, '做一个茶馆网站');
    await act(async () => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(onEdit).toHaveBeenCalledWith('做一个茶馆网站');
    expect(host.querySelector('textarea')).toBeNull();

    await act(async () => root.render(<UserBubble text="hi" />));
    expect(host.querySelector('button[aria-label="编辑这条消息"]')).toBeNull();
  });

  it('Esc 取消编辑，不发送', async () => {
    const onEdit = vi.fn(async () => true);
    await act(async () => root.render(<UserBubble text="原文" onEdit={onEdit} />));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="编辑这条消息"]')!.click());
    const area = host.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(onEdit).not.toHaveBeenCalled();
    expect(host.querySelector('.b')?.textContent).toBe('原文');
  });

  it('助手回复有复制；给了 onRegenerate 才有重新生成；流式中都不显示', async () => {
    const onRegenerate = vi.fn();
    await act(async () => root.render(<AssistantText text="好的" onRegenerate={onRegenerate} />));
    expect(host.querySelector('button[aria-label="复制这条回复"]')).not.toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="重新生成"]')!.click());
    expect(onRegenerate).toHaveBeenCalledOnce();
    await act(async () => root.render(<AssistantText text="好" streaming onRegenerate={onRegenerate} />));
    expect(host.querySelector('.wb-a-acts')).toBeNull();
  });
});
