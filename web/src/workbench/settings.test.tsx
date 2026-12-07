// 设置页：外观 / 语言 / 记忆 / 账户四块，账户可登出，主题即时生效并持久化。
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation } from '@fcloud/shared';
import { api } from '../api.js';
import { Workbench } from './Workbench.js';

const createdAt = '2026-01-01T12:00:00Z';
const conversation: Conversation = { id: 'one', title: '项目一', createdAt, updatedAt: createdAt };

function mockBase(): void {
  vi.spyOn(api, 'conversations').mockResolvedValue({ conversations: [conversation] });
  vi.spyOn(api, 'conversation').mockResolvedValue({ conversation, messages: [], tasks: [] });
  vi.spyOn(api, 'memory').mockResolvedValue({
    settings: { memoryEnabled: true, chatSearchEnabled: true }, memories: [], maxMemories: 50,
  });
}

function renderWorkbench(onLogout?: () => void): void {
  render(
    <MemoryRouter initialEntries={['/app?conversation=one']}>
      <Workbench email="user@example.test" onLogout={onLogout} onUnauthorized={() => undefined} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.classList.remove('dark');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  mockBase();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  document.documentElement.classList.remove('dark');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('设置页（四块 + 账户）', () => {
  it('展示外观 / 语言 / 记忆 / 账户，邮箱可见，登出回调可用', async () => {
    const onLogout = vi.fn();
    renderWorkbench(onLogout);
    await screen.findByRole('heading', { name: '项目一' });
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    await screen.findByText(/还没有记忆/);

    expect(screen.getByRole('heading', { name: '外观' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '语言' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '记忆' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: '账户' })).toBeTruthy();
    const settings = screen.getByRole('main', { name: '设置' });
    expect(within(settings).getByText('user@example.test')).toBeTruthy();
    expect(screen.getByRole('button', { name: '浅色' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '深色' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '中文' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'English' })).toBeTruthy();

    fireEvent.click(within(settings).getByRole('button', { name: '登出' }));
    expect(onLogout).toHaveBeenCalledTimes(1);
  });
  it('设置页切主题立即生效并持久化，关闭后回到原会话', async () => {
    renderWorkbench();
    await screen.findByRole('heading', { name: '项目一' });
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    await screen.findByText(/还没有记忆/);

    fireEvent.click(screen.getByRole('button', { name: '深色' }));
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem('fcloud-theme-v2')).toBe('dark');
    expect(screen.getByRole('button', { name: '深色' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: '浅色' }));
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(localStorage.getItem('fcloud-theme-v2')).toBe('light');

    fireEvent.click(screen.getByRole('button', { name: '关闭设置' }));
    expect(screen.getByRole('heading', { name: '项目一' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '外观' })).toBeNull();
  });
});
