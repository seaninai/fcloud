import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation } from '@fcloud/shared';
import { api } from '../api.js';
import { Workbench } from './Workbench.js';

const createdAt = '2026-01-01T12:00:00Z';
const only: Conversation = { id: 'one', title: '项目一', createdAt, updatedAt: createdAt };

let host: HTMLDivElement;
let root: Root;

async function render(path = '/app'): Promise<void> {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Workbench email="user@example.test" onUnauthorized={() => undefined} />
      </MemoryRouter>,
    );
  });
}

function button(name: string): HTMLButtonElement {
  const found = [...host.querySelectorAll('button')]
    .find((element) => element.getAttribute('aria-label') === name || element.textContent?.trim() === name);
  if (!found) throw new Error(`Missing button: ${name}`);
  return found;
}

const shell = (): HTMLElement => host.querySelector<HTMLElement>('.wb')!;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('EventSource', class extends EventTarget { close = vi.fn(); readyState = 1; });
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  localStorage.clear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [only] });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('折叠左侧会话栏', () => {
  it('点折叠按钮收起，主区左上角出现展开按钮，再点恢复', async () => {
    await render();
    expect(shell().classList.contains('collapsed')).toBe(false);

    await act(async () => button('收起会话栏').click());
    expect(shell().classList.contains('collapsed')).toBe(true);
    expect(button('展开会话栏')).toBeDefined();

    await act(async () => button('展开会话栏').click());
    expect(shell().classList.contains('collapsed')).toBe(false);
  });

  it('折叠状态存进 localStorage，重新挂载后仍然收起', async () => {
    await render();
    await act(async () => button('收起会话栏').click());
    expect(localStorage.getItem('fcloud-sidebar-collapsed')).toBe('1');

    // 模拟刷新：卸载后重新挂载，状态从 localStorage 读回来
    await act(async () => root.unmount());
    root = createRoot(host);
    await render();
    expect(shell().classList.contains('collapsed')).toBe(true);

    // 展开后写回 '0'，再挂载就是展开
    await act(async () => button('展开会话栏').click());
    expect(localStorage.getItem('fcloud-sidebar-collapsed')).toBe('0');
  });

  it('Ctrl+B 切换折叠状态（Mac 的 ⌘+B 走同一个分支）', async () => {
    await render();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(shell().classList.contains('collapsed')).toBe(true);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', metaKey: true, bubbles: true, cancelable: true }));
    });
    expect(shell().classList.contains('collapsed')).toBe(false);
  });
});
