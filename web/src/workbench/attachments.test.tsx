// 附件交互单测（2026-12）：输入框（最多 8 个 / 删除 / 粘贴截图 / 发送带 uploadIds / 失败重试）、
// 消息气泡（图片缩略图 + 大图预览、文件下载行）、uploads 消息并进上一条用户气泡。
//
// 上传本身走注入的 uploader（单测不连对象存储）；upload.ts 的预签名 / PUT 另有 upload.test.ts。
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation, Message } from '@fcloud/shared';
import { ApiRequestError } from '../api.js';
import type { UploadedAttachment, UploadInfo } from '../upload.js';
import { Composer, UserBubble } from './panels.js';
import { ConversationView } from './ConversationView.js';

const uploaded = (file: File): UploadedAttachment => ({
  uploadId: `u-${file.name}`,
  name: file.name,
  size: file.size,
  contentType: file.type || 'application/octet-stream',
});

const image = (name: string): File => new File([new Uint8Array(4)], name, { type: 'image/png' });

/** 通过隐藏的 <input type=file> 选文件（jsdom 不能构造 FileList，传数组）。 */
function pickFiles(container: HTMLElement, files: File[]): void {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) throw new Error('没有文件选择框');
  fireEvent.change(input, { target: { files } });
}

type ComposerSendOptions = {
  incognito?: boolean;
  uploadIds?: string[];
  files?: Array<{ name: string; size: number; contentType: string }>;
};

function renderComposer(overrides: Partial<Parameters<typeof Composer>[0]> = {}) {
  const onSend = vi.fn(async (_text: string, _options?: ComposerSendOptions) => true);
  const result = render(
    <Composer
      disabled={false} running={false} stopping={false} onSend={onSend} onStop={() => undefined}
      upload={async (file) => uploaded(file)}
      {...overrides}
    />,
  );
  return { ...result, onSend };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // jsdom 没有 object URL；Composer 里已经有 typeof 判断，这里补上让图片缩略图路径也被执行
  let n = 0;
  vi.stubGlobal('URL', Object.assign(URL, {
    createObjectURL: vi.fn(() => `blob:test-${n++}`),
    revokeObjectURL: vi.fn(),
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Composer 附件', () => {
  it('一次最多 15 个：第 16 个被拒并给明确提示', async () => {
    const { container } = renderComposer();
    pickFiles(container, Array.from({ length: 16 }, (_, i) => image(`shot-${i}.png`)));
    await waitFor(() => expect(container.querySelectorAll('.wb-att').length).toBe(15));
    expect(screen.getByRole('alert').textContent).toContain('最多 15 个附件');
    expect((screen.getByLabelText('添加文件') as HTMLButtonElement).disabled).toBe(true);
  });

  it('加起来超过 200MB：超出的那个标错误、不上传（3.14.2）', async () => {
    const { container } = renderComposer();
    const big = (name: string): File => {
      const file = new File([new Uint8Array(4)], name, { type: 'application/pdf' });
      Object.defineProperty(file, 'size', { value: 45 * 1024 * 1024 });
      return file;
    };
    pickFiles(container, Array.from({ length: 5 }, (_, i) => big(`doc-${i}.pdf`)));
    await waitFor(() => expect(container.querySelectorAll('.wb-att').length).toBe(5));
    await waitFor(() => expect(container.textContent).toContain('附件加起来太大，一次最多 200MB'));
  });

  it('每个附件显示文件名 + 大小，点 X 删除', async () => {
    const { container } = renderComposer();
    pickFiles(container, [image('first.png')]);
    await waitFor(() => expect(container.querySelectorAll('.wb-att').length).toBe(1));
    expect(container.textContent).toContain('first.png');
    expect(container.textContent).toContain('4 B');
    fireEvent.click(screen.getByLabelText('移除附件「first.png」'));
    await waitFor(() => expect(container.querySelectorAll('.wb-att').length).toBe(0));
  });

  it('粘贴截图（剪贴板里的文件）直接进附件条', async () => {
    const { container } = renderComposer();
    const textarea = screen.getByLabelText('消息');
    fireEvent.paste(textarea, {
      clipboardData: { files: [new File([new Uint8Array(6)], 'image.png', { type: 'image/png' })] },
    });
    await waitFor(() => expect(container.querySelectorAll('.wb-att').length).toBe(1));
    expect(screen.getByLabelText('移除附件「image.png」')).toBeTruthy();
    // 粘贴的是文件，不该把文件名塞进正文
    expect((textarea as HTMLTextAreaElement).value).toBe('');
  });

  it('发送时把文字和 uploadIds 一起交给上层；成功后清空附件', async () => {
    const { container, onSend } = renderComposer();
    pickFiles(container, [image('a.png'), image('b.png')]);
    await waitFor(() => expect(container.querySelectorAll('.wb-att').length).toBe(2));

    fireEvent.change(screen.getByLabelText('消息'), { target: { value: '看看这两张' } });
    await waitFor(() => expect((screen.getByLabelText('发送') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByLabelText('发送'));

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]![0]).toBe('看看这两张');
    expect(onSend.mock.calls[0]![1]).toMatchObject({
      incognito: false,
      uploadIds: ['u-a.png', 'u-b.png'],
      files: [{ name: 'a.png', size: 4, contentType: 'image/png' }, { name: 'b.png', size: 4, contentType: 'image/png' }],
    });
    // 成功后附件条清空
    await waitFor(() => expect(container.querySelectorAll('.wb-att').length).toBe(0));
  });

  it('上传失败显示重试；重试成功后可以发送', async () => {
    let attempt = 0;
    const upload = vi.fn(async (file: File) => {
      attempt += 1;
      if (attempt === 1) throw new ApiRequestError('UPLOAD_FAILED', 'boom', 0);
      return uploaded(file);
    });
    const { container } = renderComposer({ upload });
    pickFiles(container, [image('retry.png')]);

    await waitFor(() => expect(screen.getByLabelText('重试')).toBeTruthy());
    expect(container.textContent).toContain('上传失败，请重试');
    // 有失败的附件时不能发送
    fireEvent.change(screen.getByLabelText('消息'), { target: { value: 'hi' } });
    expect((screen.getByLabelText('发送') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByLabelText('重试'));
    await waitFor(() => expect((screen.getByLabelText('发送') as HTMLButtonElement).disabled).toBe(false));
  });

  it('超过 50MB 的文件本地就拦下，不发请求', async () => {
    const upload = vi.fn(async (file: File) => uploaded(file));
    const { container } = renderComposer({ upload });
    const huge = new File([new Uint8Array(1)], 'huge.zip', { type: 'application/zip' });
    Object.defineProperty(huge, 'size', { value: 50 * 1024 * 1024 + 1 });
    pickFiles(container, [huge]);
    await waitFor(() => expect(container.textContent).toContain('文件太大'));
    expect(upload).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('重试')).toBeNull();
  });

  it('拖拽文件：drop 也会加进附件条', async () => {
    const { container } = renderComposer();
    const composer = container.querySelector('.wb-composer');
    if (!composer) throw new Error('没有输入框');
    fireEvent.drop(composer, { dataTransfer: { files: [image('dropped.png')] } });
    await waitFor(() => expect(container.querySelectorAll('.wb-att').length).toBe(1));
    expect(screen.getByLabelText('移除附件「dropped.png」')).toBeTruthy();
  });
});

describe('UserBubble 附件', () => {
  const imageAttachment = {
    uploadId: 'i1', name: '截图 1.png', size: 2048, contentType: 'image/png',
    url: 'https://files.example.invalid/i1.png', downloadUrl: 'https://files.example.invalid/i1.png?dl',
  };
  const fileAttachment = {
    uploadId: 'f1', name: 'notes.md', size: 1024, contentType: 'text/markdown',
    url: 'https://files.example.invalid/f1.md', downloadUrl: 'https://files.example.invalid/f1.md?dl',
  };

  it('图片显示缩略图，点开是大图，Esc 关闭', async () => {
    render(<UserBubble text="看看这张" attachments={[imageAttachment, fileAttachment]} />);
    const thumb = screen.getByLabelText('查看大图：截图 1.png');
    expect(thumb.querySelector('img')?.getAttribute('src')).toBe(imageAttachment.url);
    fireEvent.click(thumb);
    const dialog = screen.getByRole('dialog', { name: '图片预览' });
    expect(dialog.querySelector('img')?.getAttribute('src')).toBe(imageAttachment.url);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('文件显示文件名 + 大小，链接走带 attachment 的下载地址', () => {
    render(<UserBubble text="附件" attachments={[fileAttachment]} />);
    const link = screen.getByText('notes.md').closest('a');
    expect(link?.getAttribute('href')).toBe(fileAttachment.downloadUrl);
    expect(link?.getAttribute('download')).toBe('notes.md');
    expect(link?.textContent).toContain('1 KB');
  });

  it('metadata 还没到 / 加载失败时降级显示，不出现破图', () => {
    const { rerender } = render(
      <UserBubble text="等附件" attachments={[{ uploadId: 'x1' }]} attachmentsStatus="loading" />,
    );
    expect(screen.getByText('正在加载附件…')).toBeTruthy();
    rerender(<UserBubble text="等附件" attachments={[{ uploadId: 'x1' }]} attachmentsStatus="error" />);
    expect(screen.getByText('附件加载失败')).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
  });

  it('只有附件、没有文字时也渲染气泡内容', () => {
    render(<UserBubble text="" attachments={[imageAttachment]} />);
    expect(screen.getByLabelText('查看大图：截图 1.png')).toBeTruthy();
    // 没有文字就不显示复制按钮
    expect(screen.queryByLabelText('复制这条消息')).toBeNull();
  });
});

describe('ConversationView：uploads 消息并进上一条用户气泡', () => {
  const createdAt = '2026-01-01T12:00:00Z';
  const conversation: Conversation = { id: 'c1', title: '附件会话', createdAt, updatedAt: createdAt, incognito: false };
  const info: UploadInfo = {
    uploadId: 'u1', name: '截图.png', size: 4096, contentType: 'image/png',
    url: 'https://files.example.invalid/u1.png', downloadUrl: 'https://files.example.invalid/u1.png?dl',
  };
  const messages: Message[] = [
    { id: 1, conversationId: 'c1', taskId: null, role: 'user', content: { type: 'text', text: '看看这张截图' }, createdAt },
    { id: 2, conversationId: 'c1', taskId: null, role: 'user', content: { type: 'uploads', uploadIds: ['u1'] }, createdAt },
    { id: 3, conversationId: 'c1', taskId: null, role: 'assistant', content: { type: 'text', text: '收到' }, createdAt },
    { id: 4, conversationId: 'c1', taskId: null, role: 'user', content: { type: 'text', text: '再问一句' }, createdAt },
  ];

  it('文字 + 附件只出现一个用户气泡，缩略图来自 /api/uploads 的 metadata', async () => {
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toContain('/api/uploads?ids=u1');
      return new Response(JSON.stringify({ uploads: [info] }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchStub);
    render(
      <ConversationView
        id="c1" title="附件会话" onMenu={() => undefined} previewOpen={false} setPreviewOpen={() => undefined}
        onActive={() => undefined} onUnauthorized={() => undefined}
        load={async () => ({ conversation, messages, tasks: [] })}
        submit={async () => { throw new Error('不该发送'); }}
      />,
    );

    await waitFor(() => expect(screen.getByLabelText('查看大图：截图.png')).toBeTruthy());
    // 老的「附件 · N 个文件」占位不再出现
    expect(screen.queryByText(/附件 · 1 个文件/)).toBeNull();
    // 带附件的那条 + 后面普通的那条 = 两个用户气泡（附件记录不再单独成气泡）
    expect(document.querySelectorAll('.wb-u').length).toBe(2);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });
});
