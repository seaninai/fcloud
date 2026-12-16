// slides 新交付形态（2026-12）：首页预览图 + .pptx / .pdf 双下载，不再显示网页链接。
import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Task } from '@fcloud/shared';
import { AssistantTurn, isPptxUrl, officePreviewUrl, PreviewPanel, slideFilesFromUrl, type PreviewItem, type Verification } from './panels.js';
import { fullPrompt, KIND_META, templatesOf } from './templates.js';

const TASK_ID = '01m8zhxhff473gfs2k7hxnq36a';
const BASE = `https://files.example.test/p/${TASK_ID}`;
const PPTX = `${BASE}/%E5%AD%A3%E5%BA%A6%E5%A4%8D%E7%9B%98.pptx`;
const PDF = `${BASE}/%E5%AD%A3%E5%BA%A6%E5%A4%8D%E7%9B%98.pdf`;
const PREVIEW = `${BASE}/__checks/preview.png`;

function makeSlidesTask(): Task {
  const now = new Date().toISOString();
  return {
    id: TASK_ID,
    conversationId: '01m8zhxhff473gfs2k7hxnq36b',
    type: 'slides',
    status: 'done',
    prompt: '做一套约 6 页的季度复盘 PPT',
    url: PPTX,
    error: null,
    attempt: 1,
    tokensIn: 0,
    tokensOut: 0,
    createdAt: now,
    startedAt: now,
    finishedAt: now,
  };
}

const verification: Verification = {
  checks: [{ name: 'verify.slides.pages', ok: true, detail: '共 6 页（要求约 6 页，允许 ±1）' }],
  screenshots: [PREVIEW],
  // 实际 worker 的上传顺序是 pdf 先（find 排序），前端按返回顺序展示
  files: [
    { kind: 'pdf', name: '季度复盘.pdf', url: PDF },
    { kind: 'pptx', name: '季度复盘.pptx', url: PPTX },
  ],
};

function renderSlides(v: Verification | undefined = verification): HTMLElement {
  const task = makeSlidesTask();
  const { container } = render(
    <AssistantTurn
      task={task}
      status="done"
      url={task.url}
      events={[]}
      summary="已完成"
      title="季度复盘"
      stopping={false}
      verification={v}
      onPreview={vi.fn()}
      onReplay={vi.fn()}
    />,
  );
  return container;
}

describe('slides 成果卡', () => {
  it('显示首页预览图 + PPTX/PDF 两个下载，不再有打开网页链接', () => {
    const container = renderSlides();
    const image = container.querySelector<HTMLImageElement>('.wb-office-shot.slide img');
    expect(image?.getAttribute('src')).toBe(PREVIEW);

    const links = [...container.querySelectorAll<HTMLAnchorElement>('.btns a')];
    expect(links.map((a) => a.textContent?.trim())).toEqual(['下载 PDF', '下载 PPTX']);
    expect(links.map((a) => a.getAttribute('href'))).toEqual([PDF, PPTX]);
    expect(links.map((a) => a.getAttribute('download'))).toEqual(['季度复盘.pdf', '季度复盘.pptx']);

    // 不再渲染 iframe / 「打开」按钮 / 完整 URL 文本
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.textContent).not.toContain('打开');
    expect(container.textContent).not.toContain('https://');
    expect(container.textContent).toContain('季度复盘.pptx');
  });

  it('点击预览图进入预览面板；图片失败时隐藏缩略图但两个下载仍在', () => {
    const task = makeSlidesTask();
    const onPreview = vi.fn();
    const { container } = render(
      <AssistantTurn task={task} status="done" url={task.url} events={[]} summary="已完成" title="季度复盘"
        stopping={false} verification={verification} onPreview={onPreview} onReplay={vi.fn()} />,
    );
    fireEvent.click(container.querySelector('.wb-office-shot.slide')!);
    expect(onPreview).toHaveBeenCalledWith(TASK_ID);

    fireEvent.error(container.querySelector('.wb-office-shot.slide img')!);
    expect(container.querySelector('.wb-office-shot')).toBeNull();
    expect(container.querySelectorAll('.btns a[download]')).toHaveLength(2);
  });

  it('老 slides 任务（没有 files）保留旧的目录预览回退', () => {
    const task = makeSlidesTask();
    const legacyUrl = `${BASE}/`;
    const { container } = render(
      <AssistantTurn task={{ ...task, url: legacyUrl }} status="done" url={legacyUrl} events={[]} summary="已完成"
        title="旧幻灯片" stopping={false} verification={{ checks: [], screenshots: [] }} onPreview={vi.fn()} onReplay={vi.fn()} />,
    );
    // 卡片本身不渲染 iframe；旧任务走「预览 / 打开」按钮（预览面板才用 iframe）
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.textContent).toContain('打开');
    expect(container.textContent).not.toContain('下载 PPTX');
  });

  it('files 元数据迟到时：从 .pptx URL 推导两个下载，不退回打开/iframe', () => {
    const task = makeSlidesTask();
    const { container } = render(
      <AssistantTurn task={task} status="done" url={task.url} events={[]} summary="已完成" title="季度复盘"
        stopping={false} onPreview={vi.fn()} onReplay={vi.fn()} />,
    );
    const links = [...container.querySelectorAll<HTMLAnchorElement>('.btns a')];
    expect(links.map((a) => a.textContent?.trim())).toEqual(['下载 PDF', '下载 PPTX']);
    expect(links.map((a) => a.getAttribute('href'))).toEqual([PDF, PPTX]);
    expect(container.textContent).not.toContain('打开');
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('.wb-office-shot')).toBeNull();
  });

  it('officePreviewUrl / URL 识别：只有新 slides（.pptx 文件）才用截图', () => {
    expect(officePreviewUrl('slides', verification)).toBe(PREVIEW);
    expect(officePreviewUrl('slides', { checks: [], screenshots: [PREVIEW] })).toBeUndefined();
    expect(officePreviewUrl('docx', { checks: [], screenshots: [PREVIEW] })).toBe(PREVIEW);
    expect(isPptxUrl(PPTX)).toBe(true);
    expect(isPptxUrl(`${BASE}/`)).toBe(false);
    expect(slideFilesFromUrl(PPTX, '季度复盘')?.map((f) => f.kind)).toEqual(['pdf', 'pptx']);
    expect(slideFilesFromUrl(`${BASE}/`, '季度复盘')).toBeUndefined();
  });
});

describe('slides 预览面板', () => {
  it('新 slides 有预览 PDF（3.15.6）：内嵌 __checks/slides.pdf 翻页看全部，绝不内嵌带下载头的交付 PDF', () => {
    const SLIDES_PDF = `${BASE}/__checks/slides.pdf`;
    const files = verification.files!.map((file) => file.kind === 'pptx' ? { ...file, pdf: SLIDES_PDF } : file);
    const item: PreviewItem = { id: TASK_ID, type: 'slides', url: PPTX, title: '季度复盘', imageUrl: PREVIEW, files };
    const { container } = render(
      <PreviewPanel items={[item]} selected={item} onSelect={vi.fn()} onClose={vi.fn()} />,
    );
    const frame = container.querySelector('iframe.wb-pv-pdf');
    expect(frame?.getAttribute('src')).toBe(`${SLIDES_PDF}#view=FitH`);
    expect(container.querySelector(`iframe[src^="${PDF}"]`)).toBeNull();
    expect(container.querySelector('.wb-office-preview img')).toBeNull();
    // 「打开完整 PDF」也指向预览副本；没有文件 tab
    expect(container.querySelector('a[aria-label="在新窗口打开完整 PDF"]')?.getAttribute('href')).toBe(SLIDES_PDF);
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(0);
    expect(container.textContent).toContain('季度复盘.pptx');
  });

  it('老 slides（没有预览 PDF）仍显示首页图，不内嵌交付的 PDF（它带下载响应头，内嵌会触发下载）', () => {
    const item: PreviewItem = {
      id: TASK_ID, type: 'slides', url: PPTX, title: '季度复盘', imageUrl: PREVIEW, files: verification.files,
    };
    const { container } = render(
      <PreviewPanel items={[item]} selected={item} onSelect={vi.fn()} onClose={vi.fn()} />,
    );
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.querySelector('.wb-office-preview img')?.getAttribute('src')).toBe(PREVIEW);
    expect(container.querySelector('a[aria-label="新窗口打开"]')).toBeNull();
    expect(container.textContent).toContain('季度复盘.pptx');
  });

  it('新 slides 没有 PDF、也没有预览图时给出下载提示，不回落到网页 iframe', () => {
    const files = verification.files!.filter((file) => file.kind !== 'pdf');
    const item: PreviewItem = {
      id: TASK_ID, type: 'slides', url: PPTX, title: '季度复盘', files,
    };
    const { container } = render(
      <PreviewPanel items={[item]} selected={item} onSelect={vi.fn()} onClose={vi.fn()} />,
    );
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.textContent).toContain('可下载 PPTX / PDF 查看');
  });

  it('多文件 Word：当前 tab 有 PDF 就显示 PDF，切到没有 PDF 的文件回到首页图（3.15.0）', () => {
    const files = [
      { kind: 'docx' as const, name: '实验一.docx', url: 'https://files.test/p/t/a.docx', preview: 'https://files.test/p/t/__checks/preview.png', pdf: 'https://files.test/p/t/__checks/preview.pdf' },
      { kind: 'docx' as const, name: '实验二.docx', url: 'https://files.test/p/t/b.docx', preview: 'https://files.test/p/t/__checks/preview-2.png' },
    ];
    const item: PreviewItem = { id: TASK_ID, type: 'docx', url: files[0]!.url, title: '实验', imageUrl: files[0]!.preview, files };
    const first = render(<PreviewPanel items={[item]} selected={item} onSelect={vi.fn()} onClose={vi.fn()} selectedFile="实验一.docx" />);
    expect(first.container.querySelector('iframe.wb-pv-pdf')?.getAttribute('src')).toBe(`${files[0]!.pdf}#view=FitH`);
    expect(first.container.querySelectorAll('[role="tab"]')).toHaveLength(2);
    first.unmount();
    const second = render(<PreviewPanel items={[item]} selected={item} onSelect={vi.fn()} onClose={vi.fn()} selectedFile="实验二.docx" />);
    expect(second.container.querySelector('iframe')).toBeNull();
    expect(second.container.querySelector('.wb-office-preview img')?.getAttribute('src')).toBe(files[1]!.preview);
  });

  it('单个 Word 也用整份 PDF 预览，没有文件 tab（3.15.2）', () => {
    const files = [{ kind: 'docx' as const, name: '报告.docx', url: 'https://files.test/p/t/r.docx', preview: 'https://files.test/p/t/__checks/preview.png', pdf: 'https://files.test/p/t/__checks/preview.pdf' }];
    const item: PreviewItem = { id: TASK_ID, type: 'docx', url: files[0]!.url, title: '报告', imageUrl: files[0]!.preview, files };
    const { container } = render(<PreviewPanel items={[item]} selected={item} onSelect={vi.fn()} onClose={vi.fn()} />);
    expect(container.querySelector('iframe.wb-pv-pdf')?.getAttribute('src')).toBe(`${files[0]!.pdf}#view=FitH`);
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(0);
  });
});

describe('slides 模板不再把模型带回网页版', () => {
  it('KIND_META 提示可下载 .pptx', () => {
    expect(KIND_META.slides.hint).toContain('.pptx');
    expect(KIND_META.slides.hint).not.toContain('网页版');
  });

  it('八个 PPT 模板的完整提示词都不含 index.html / Vite / 390px，且要求 .pptx', () => {
    const decks = templatesOf('slides');
    expect(decks).toHaveLength(8);
    for (const deck of decks) {
      const prompt = fullPrompt(deck);
      expect(prompt).toContain('.pptx');
      expect(prompt).not.toContain('index.html');
      expect(prompt).not.toContain('Vite');
      expect(prompt).not.toContain('390px');
      expect(prompt).toContain('16:9');
    }
  });
});
