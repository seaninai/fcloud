// 3.13 多文件交付：docx 任务做了 3 份 Word，成果卡要能逐个看、逐个下、一次全下。
import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Task } from '@fcloud/shared';
import { AssistantTurn, deliveredFiles, formatBytes, PreviewPanel, type PreviewItem, type Verification } from './panels.js';

const TASK_ID = '01m8zhxhff473gfs2k7hxnq36a';
const BASE = `https://files.example.test/p/${TASK_ID}`;
const f = (name: string, preview?: string) => ({
  kind: 'docx' as const, name, url: `${BASE}/${encodeURIComponent(name)}`, size: 20480, ...(preview ? { preview: `${BASE}/__checks/${preview}` } : {}),
});
const FILES = [f('周一_会议纪要.docx', 'preview.png'), f('周二_会议纪要.docx', 'preview-2.png'), f('周三_会议纪要.docx')];
const ZIP = { kind: 'zip' as const, name: 'all-files.zip', url: `${BASE}/__checks/all-files.zip`, size: 61000 };

const verification: Verification = {
  checks: [{ name: 'verify.docx.parse', ok: true, detail: '周一_会议纪要.docx：能打开' }],
  screenshots: [FILES[0]!.preview!, FILES[1]!.preview!],
  files: [...FILES, ZIP],
};

function makeTask(): Task {
  const now = new Date().toISOString();
  return {
    id: TASK_ID, conversationId: '01m8zhxhff473gfs2k7hxnq36b', type: 'docx', status: 'done', prompt: '三份会议纪要',
    url: FILES[0]!.url, error: null, attempt: 1, tokensIn: 0, tokensOut: 0, createdAt: now, startedAt: now, finishedAt: now,
  };
}

function renderCard(v: Verification | undefined = verification, onPreview = vi.fn()): HTMLElement {
  const task = makeTask();
  const { container } = render(
    <AssistantTurn task={task} status="done" url={task.url} events={[]} summary="已完成" title="会议纪要"
      stopping={false} verification={v} onPreview={onPreview} onReplay={vi.fn()} />,
  );
  return container;
}

describe('多文件成果卡', () => {
  it('列出全部 3 个文件，每个都有下载链接；有「全部下载」zip', () => {
    const container = renderCard();
    const rows = container.querySelectorAll('.wb-files li');
    expect(rows).toHaveLength(3);
    for (const file of FILES) {
      expect(container.querySelector(`.wb-files a[href="${file.url}"]`)?.getAttribute('download')).toBe(file.name);
    }
    const all = container.querySelector(`a[href="${ZIP.url}"]`);
    expect(all?.textContent).toContain('全部下载');
    expect(container.textContent).toContain('共 3 个文件');
    expect(container.textContent).toContain('20 KB');
  });

  it('点一行切换上方预览图和主下载；没有预览图的文件不显示缩略图', () => {
    const container = renderCard();
    expect(container.querySelector('.wb-office-shot img')?.getAttribute('src')).toBe(FILES[0]!.preview);
    fireEvent.click(container.querySelectorAll<HTMLButtonElement>('.wb-files .pick')[1]!);
    expect(container.querySelector('.wb-office-shot img')?.getAttribute('src')).toBe(FILES[1]!.preview);
    expect(container.querySelector('.btns .btn-primary')?.getAttribute('href')).toBe(FILES[1]!.url);
    fireEvent.click(container.querySelectorAll<HTMLButtonElement>('.wb-files .pick')[2]!);
    expect(container.querySelector('.wb-office-shot')).toBeNull();
    expect(container.querySelector('.btns .btn-primary')?.getAttribute('href')).toBe(FILES[2]!.url);
  });

  it('眼睛按钮带着文件名打开预览面板', () => {
    const onPreview = vi.fn();
    const container = renderCard(verification, onPreview);
    fireEvent.click(container.querySelector<HTMLButtonElement>('button[aria-label="预览 周二_会议纪要.docx"]')!);
    expect(onPreview).toHaveBeenCalledWith(TASK_ID, '周二_会议纪要.docx');
  });

  it('只有一个文件 / 老任务：保持原来的单文件卡片', () => {
    expect(deliveredFiles('docx', { checks: [], screenshots: [], files: [FILES[0]!] })).toBeUndefined();
    expect(deliveredFiles('slides', verification)).toBeUndefined();
    const container = renderCard({ checks: [], screenshots: [FILES[0]!.preview!] });
    expect(container.querySelector('.wb-files')).toBeNull();
    expect(container.textContent).toContain('下载');
  });

  it('formatBytes', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(20480)).toBe('20 KB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB');
    expect(formatBytes(undefined)).toBe('');
  });
});

describe('多文件预览面板', () => {
  const item: PreviewItem = { id: TASK_ID, type: 'docx', url: FILES[0]!.url, title: '会议纪要', imageUrl: FILES[0]!.preview, files: [...FILES, ZIP] };

  it('顶部列出文件（不含 zip），按选中的文件显示预览图', () => {
    const onSelectFile = vi.fn();
    const { container } = render(
      <PreviewPanel items={[item]} selected={item} onSelect={vi.fn()} onClose={vi.fn()} selectedFile="周二_会议纪要.docx" onSelectFile={onSelectFile} />,
    );
    const tabs = container.querySelectorAll('.wb-pv-files [role="tab"]');
    expect(tabs).toHaveLength(3);
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('.wb-office-preview img')?.getAttribute('src')).toBe(FILES[1]!.preview);
    expect(container.querySelector('.wb-pv-h .u2')?.textContent).toBe('周二_会议纪要.docx');
    fireEvent.click(tabs[2]!);
    expect(onSelectFile).toHaveBeenCalledWith('周三_会议纪要.docx');
  });

  it('选中没有预览图的文件：提示下载，下载按钮指向该文件', () => {
    const { container } = render(
      <PreviewPanel items={[item]} selected={item} onSelect={vi.fn()} onClose={vi.fn()} selectedFile="周三_会议纪要.docx" />,
    );
    expect(container.querySelector('.wb-office-preview')).toBeNull();
    expect(container.textContent).toContain('这个文件没有预览图');
    expect(container.querySelector(`.wb-pv-h a[href="${FILES[2]!.url}"]`)).not.toBeNull();
  });
});
