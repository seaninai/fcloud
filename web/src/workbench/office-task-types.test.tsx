// issue #44：docx / xlsx 两个新任务类型在 UI 上的呈现。
//
// 为什么需要这组测试：TaskType 从 4 个扩到 6 个，`taskTypeNames` 是
// `Record<TaskType, string>` 的穷举映射，任一键缺失都会让全仓 typecheck 失败；
// 但类型通过不等于运行时文案对——这里直接渲染 docx / xlsx 的任务回合，
// 断言任务区的无障碍名称（aria-label）拿到的是「Word 文档」「Excel 表格」，
// 而不是 undefined 拼出来的「undefined任务进度」。
import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Task, TaskType } from '@fcloud/shared';
import { AssistantTurn, taskTypeNames, type Verification } from './panels.js';

/** 造一个最小任务对象；只填渲染会读到的字段。 */
/**
 * 产物 URL 按类型给不同形态（与 CONTRACTS §6.1 一致）：
 *   docx / xlsx → 文件本身，末段是文件名
 *   site / slides / video / review → 目录（以 / 结尾）
 */
function artifactUrl(type: TaskType): string {
  const base = 'https://files.example.test/p/01m8zhxhff473gfs2k7hxnq36a';
  if (type === 'docx') return `${base}/周报.docx`;
  if (type === 'xlsx') return `${base}/预算表.xlsx`;
  return `${base}/`;
}

function makeTask(type: TaskType): Task {
  const now = new Date().toISOString();
  return {
    id: '01m8zhxhff473gfs2k7hxnq36a',
    conversationId: '01m8zhxhff473gfs2k7hxnq36b',
    type,
    status: 'done',
    prompt: '做一份周报',
    url: artifactUrl(type),
    error: null,
    attempt: 1,
    tokensIn: 0,
    tokensOut: 0,
    createdAt: now,
    startedAt: now,
    finishedAt: now,
  };
}

function renderTurn(type: TaskType, verification?: Verification, onPreview = vi.fn()): HTMLElement {
  const { container } = render(
    <AssistantTurn
      task={makeTask(type)}
      status="done"
      url={makeTask(type).url}
      events={[]}
      summary="已完成"
      title="周报"
      stopping={false}
      verification={verification}
      onPreview={onPreview}
      onReplay={vi.fn()} onStop={vi.fn()}
    />,
  );
  return container;
}

describe('docx / xlsx 任务类型（issue #44）', () => {
  it('taskTypeNames 覆盖全部 6 种任务类型', () => {
    // 键集合必须与 TaskType 的取值完全一致，不能有 undefined
    expect(Object.keys(taskTypeNames).sort()).toEqual(
      ['docx', 'review', 'site', 'slides', 'video', 'xlsx'],
    );
    for (const name of Object.values(taskTypeNames)) {
      expect(typeof name).toBe('string');
      expect(name.length).toBeGreaterThan(0);
    }
  });

  it('docx 任务区的无障碍名称是「Word 文档任务进度」', () => {
    const container = renderTurn('docx');
    const region = container.querySelector('section');
    expect(region?.getAttribute('aria-label')).toBe('Word 文档任务进度');
  });

  it('xlsx 任务区的无障碍名称是「Excel 表格任务进度」', () => {
    const container = renderTurn('xlsx');
    const region = container.querySelector('section');
    expect(region?.getAttribute('aria-label')).toBe('Excel 表格任务进度');
  });

  it('原有四种类型文案没有被改动（回归）', () => {
    expect(renderTurn('site').querySelector('section')?.getAttribute('aria-label')).toBe('网站任务进度');
    expect(renderTurn('slides').querySelector('section')?.getAttribute('aria-label')).toBe('幻灯片任务进度');
    expect(renderTurn('video').querySelector('section')?.getAttribute('aria-label')).toBe('视频任务进度');
    expect(renderTurn('review').querySelector('section')?.getAttribute('aria-label')).toBe('代码审查任务进度');
  });

  it('docx 任务渲染出成果卡（下载链接指向文件本身）', () => {
    const container = renderTurn('docx');
    const link = container.querySelector('a[href*="周报.docx"]');
    expect(link).not.toBeNull();
  });
});

// ---------- 成果卡形态（issue #57） ----------
describe('成果卡：文档类给下载、网页类给预览', () => {
  /** 找成果卡里的所有按钮 / 链接文本。 */
  function buttonTexts(container: HTMLElement): string[] {
    return [...container.querySelectorAll('a, button')].map((node) => node.textContent?.trim() ?? '');
  }

  it('docx：显示文件名 + 「下载」，没有「预览」按钮', () => {
    const container = renderTurn('docx');
    expect(buttonTexts(container)).toContain('下载');
    expect(buttonTexts(container)).not.toContain('预览');
    expect(container.querySelector('.wb-office-shot')).toBeNull();
    // 下载链接带 download 属性（浏览器存盘而不是尝试打开）
    const download = container.querySelector('a[download]');
    expect(download).not.toBeNull();
    expect(download?.getAttribute('download')).toBe('周报.docx');
    // 文件名可见（而不是原样铺一条完整 URL）
    expect(container.textContent).toContain('周报.docx');
  });

  it('xlsx：同样是文件名 + 「下载」', () => {
    const container = renderTurn('xlsx');
    expect(buttonTexts(container)).toContain('下载');
    expect(buttonTexts(container)).not.toContain('预览');
    expect(container.querySelector('.wb-office-shot')).toBeNull();
    expect(container.querySelector('a[download]')?.getAttribute('download')).toBe('预算表.xlsx');
    expect(container.textContent).toContain('预算表.xlsx');
  });

  it('site：仍然是「预览」+「打开」（不走下载形态）', () => {
    const container = renderTurn('site');
    expect(buttonTexts(container)).toContain('预览');
    expect(buttonTexts(container)).toContain('打开');
    expect(buttonTexts(container)).not.toContain('下载');
    // 网页类在新窗口打开，不带 download
    expect(container.querySelector('a[download]')).toBeNull();
  });

  it.each([['docx', '周报.docx'], ['xlsx', '预算表.xlsx']] as const)(
    '%s：预览在原文件下载按钮之前，点击进入预览面板', (type, fileName) => {
      const onPreview = vi.fn();
      const previewUrl = 'https://files.example.test/p/01m8zhxhff473gfs2k7hxnq36a/__checks/preview.png';
      const container = renderTurn(type, { checks: [], screenshots: [previewUrl] }, onPreview);
      const thumbnail = container.querySelector<HTMLButtonElement>('.wb-office-shot')!;
      const download = container.querySelector('.btns a[download]')!;
      expect(thumbnail.getAttribute('aria-label')).toBe(`放大预览：${fileName}`);
      expect(thumbnail.querySelector('img')?.getAttribute('src')).toBe(previewUrl);
      expect(download.getAttribute('href')).toBe(artifactUrl(type));
      expect(download.getAttribute('download')).toBe(fileName);
      expect(thumbnail.compareDocumentPosition(download) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      fireEvent.click(thumbnail);
      expect(onPreview).toHaveBeenCalledWith(makeTask(type).id);
    },
  );

  it('预览图加载失败时恢复下载卡片', () => {
    const previewUrl = 'https://files.example.test/p/01m8zhxhff473gfs2k7hxnq36a/__checks/preview.png';
    const container = renderTurn('xlsx', { checks: [], screenshots: [previewUrl] });
    fireEvent.error(container.querySelector('.wb-office-shot img')!);
    expect(container.querySelector('.wb-office-shot')).toBeNull();
    expect(container.querySelector('.btns a[download="预算表.xlsx"]')?.getAttribute('href')).toBe(artifactUrl('xlsx'));
  });

  it('docx 的验收项照常显示（下载形态不影响 FinalCheck 结果）', () => {
    const { container } = render(
      <AssistantTurn
        task={makeTask('docx')}
        status="done"
        url={makeTask('docx').url}
        events={[]}
        summary="已完成"
        title="周报"
        verification={{
          checks: [{ name: 'verify.docx.parse', ok: true, detail: 'Word 文件可以正常打开（11 个段落、1 个表格）' }],
          screenshots: [],
        }}
        stopping={false}
        onPreview={vi.fn()}
        onReplay={vi.fn()} onStop={vi.fn()}
      />,
    );
    expect(container.textContent).toContain('FinalCheck 验收通过');
  });
});
