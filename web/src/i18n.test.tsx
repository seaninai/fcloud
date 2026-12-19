// 中英文：默认 zh、切换 en 持久化并同步 <html lang>；英文界面不留中文静态文案。
// 还覆盖「切语言不丢草稿、不重建 SSE」——设置页只隐藏会话视图，不卸载它。
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation, Task } from '@fcloud/shared';
import { api } from './api.js';
import { detectLang, I18nProvider, readLang, useI18n } from './i18n.js';
import { STYLES } from './workbench/styles.js';
import { KIND_META, TEMPLATES, templateDesc, templateName } from './workbench/templates.js';
import { Workbench } from './workbench/Workbench.js';

const createdAt = '2026-01-01T12:00:00Z';
const conversation: Conversation = { id: 'one', title: '项目一', createdAt, updatedAt: createdAt };
const running: Task = {
  id: 'task-1', conversationId: conversation.id, type: 'site', prompt: '做网站', status: 'running',
  url: null, error: null, attempt: 1, tokensIn: 0, tokensOut: 0, createdAt, startedAt: createdAt, finishedAt: null,
};

class EventSourceStub extends EventTarget {
  static CLOSED = 2;
  static instances: EventSourceStub[] = [];
  close = vi.fn();
  onerror?: () => void;
  readyState = 1;
  constructor(readonly url: string) {
    super();
    EventSourceStub.instances.push(this);
  }
}

function Probe(): React.JSX.Element {
  const { lang, setLang, t } = useI18n();
  return (
    <>
      <span data-testid="lang">{lang}</span>
      <span>{t('settings.title')}</span>
      <button type="button" onClick={() => setLang('en')}>switch-en</button>
    </>
  );
}

function renderApp(path = '/app'): void {
  render(
    <I18nProvider>
      <MemoryRouter initialEntries={[path]}>
        <Workbench email="user@example.test" onLogout={() => undefined} onUnauthorized={() => undefined} />
      </MemoryRouter>
    </I18nProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.lang = '';
  vi.stubGlobal('EventSource', EventSourceStub);
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
});

afterEach(() => {
  cleanup();
  EventSourceStub.instances = [];
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('模板与风格的英文元数据', () => {
  it('54 个模板（3.21 加了 4 个游戏）都有英文名和简介，KIND_META 每个类型都有英文标签', () => {
    expect(TEMPLATES).toHaveLength(54);
    for (const template of TEMPLATES) {
      expect(template.nameEn?.trim()).toBeTruthy();
      expect(template.descEn?.trim()).toBeTruthy();
      expect(templateName(template, 'en')).toBe(template.nameEn);
      expect(templateDesc(template, 'en')).toBe(template.descEn);
    }
    for (const meta of Object.values(KIND_META)) {
      expect(meta.labelEn.trim()).toBeTruthy();
      expect(meta.actionEn.trim()).toBeTruthy();
      expect(meta.hintEn.trim()).toBeTruthy();
    }
  });

  it('10 个设计风格都有英文名', () => {
    expect(Object.keys(STYLES)).toHaveLength(10);
    for (const style of Object.values(STYLES)) expect(style.nameEn.trim()).toBeTruthy();
  });
});

describe('浏览器语言自动识别（3.6.0）', () => {
  it('中文浏览器 → zh，其他 → en，拿不到 → zh', () => {
    expect(detectLang(['zh-CN', 'en'])).toBe('zh');
    expect(detectLang(['zh-TW'])).toBe('zh');
    expect(detectLang(['en-IE', 'zh-CN'])).toBe('en');
    expect(detectLang(['fr-FR'])).toBe('en');
    expect(detectLang([])).toBe('zh');
    expect(detectLang(undefined)).toBe('zh');
  });

  it('没手动选过 → 按浏览器语言；选过 → 用选过的', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-IE']);
    expect(readLang()).toBe('en');
    localStorage.setItem('fcloud-lang', 'zh');
    expect(readLang()).toBe('zh');
  });
});

describe('语言状态', () => {
  beforeEach(() => {
    // 这一组按中文浏览器测（切换 / 持久化的行为与默认语言无关）
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['zh-CN']);
  });

  it('readLang：中文浏览器默认 zh，只认 en / zh，非法值按浏览器语言', () => {
    expect(readLang()).toBe('zh');
    localStorage.setItem('fcloud-lang', 'en');
    expect(readLang()).toBe('en');
    localStorage.setItem('fcloud-lang', 'fr');
    expect(readLang()).toBe('zh');
  });

  it('切换 en 立即生效、持久化并更新 <html lang>', () => {
    const { unmount } = render(<I18nProvider><Probe /></I18nProvider>);
    expect(screen.getByTestId('lang').textContent).toBe('zh');
    expect(screen.getByText('设置')).toBeTruthy();
    expect(document.documentElement.lang).toBe('zh-CN');

    fireEvent.click(screen.getByText('switch-en'));
    expect(screen.getByTestId('lang').textContent).toBe('en');
    expect(screen.getByText('Settings')).toBeTruthy();
    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem('fcloud-lang')).toBe('en');

    unmount();
    expect(readLang()).toBe('en');
  });

  it('英文模式下 /app 静态 UI 不残留中文（空态 + 模板选择器）', async () => {
    localStorage.setItem('fcloud-lang', 'en');
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [] });

    renderApp();
    expect(await screen.findByText('What can I help you with?')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'New chat' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy();

    fireEvent.click(screen.getByText('Make a site'));
    const picker = screen.getByRole('dialog', { name: 'Choose a template' });
    expect(picker).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use template: Corner Cafe' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View demo: Corner Cafe (new window)' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('英文设置页四块与记忆文案无中文', async () => {
    localStorage.setItem('fcloud-lang', 'en');
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [conversation] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation, messages: [], tasks: [] });
    vi.spyOn(api, 'memory').mockResolvedValue({
      settings: { memoryEnabled: true, chatSearchEnabled: true }, memories: [], maxMemories: 50,
    });

    renderApp('/app?conversation=one');
    await screen.findByRole('heading', { name: '项目一' });
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));

    const settings = screen.getByRole('main', { name: 'Settings' });
    for (const name of ['Appearance', 'Language', 'Memory', 'Account']) {
      expect(within(settings).getByRole('heading', { name })).toBeTruthy();
    }
    expect(within(settings).getByRole('switch', { name: 'Generate and use memories' })).toBeTruthy();
    expect(await within(settings).findByText(/No memories yet/)).toBeTruthy();
    expect(within(settings).getByRole('button', { name: 'Sign out' })).toBeTruthy();
    // 语言选项「中文」是语言自称，按设计保留；其余静态文案必须全英文
    expect(settings.textContent?.replace('中文', '')).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('切换语言不丢输入草稿、不断开正在运行会话的 SSE', async () => {
    vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [conversation] });
    vi.spyOn(api, 'conversation').mockResolvedValue({ conversation, messages: [], tasks: [running] });
    vi.spyOn(api, 'memory').mockResolvedValue({
      settings: { memoryEnabled: true, chatSearchEnabled: true }, memories: [], maxMemories: 50,
    });

    renderApp('/app?conversation=one');
    expect(await screen.findByRole('heading', { name: '项目一' })).toBeTruthy();
    await waitFor(() => expect(EventSourceStub.instances).toHaveLength(1));
    const source = EventSourceStub.instances.find((item) => item.url.endsWith('/api/tasks/task-1/events'))!;
    expect(source).toBeTruthy();

    const area = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息"]')!;
    fireEvent.change(area, { target: { value: '还没发出去的草稿' } });
    expect(area.value).toBe('还没发出去的草稿');

    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.click(screen.getByRole('button', { name: 'English' }));
    expect(document.documentElement.lang).toBe('en');

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.value).toBe('还没发出去的草稿');
    expect(EventSourceStub.instances).toHaveLength(1);
    expect(source.close).not.toHaveBeenCalled();
  });
});
