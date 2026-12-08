// 默认浅色（issue：首屏不再先黑再白）。
//
// 三条口径：
//   1. 没有保存过主题时，即使系统是深色也返回 light；
//   2. 保存过 dark 才保持 dark；非法值回退 light；
//   3. applyTheme 仍持久化并切换 documentElement 的 .dark。
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyTheme, readTheme } from './ThemeToggle.js';

afterEach(() => {
  localStorage.clear();
  document.documentElement.classList.remove('dark');
  vi.unstubAllGlobals();
});

describe('默认浅色', () => {
  it('没有 saved 时一律 light，不跟随系统深色', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    expect(readTheme()).toBe('light');
  });

  it('saved dark 保持 dark，非法值回到 light', () => {
    localStorage.setItem('fcloud-theme-v2', 'dark');
    expect(readTheme()).toBe('dark');
    localStorage.setItem('fcloud-theme-v2', 'sepia');
    expect(readTheme()).toBe('light');
  });

  it('旧版本的 fcloud-theme=dark 被忽略一次，升级后先回到浅色', () => {
    localStorage.setItem('fcloud-theme', 'dark');
    expect(readTheme()).toBe('light');
    applyTheme('light');
    expect(localStorage.getItem('fcloud-theme')).toBeNull();
  });

  it('applyTheme 持久化并切换 .dark', () => {
    applyTheme('dark');
    expect(localStorage.getItem('fcloud-theme-v2')).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(readTheme()).toBe('dark');

    applyTheme('light');
    expect(localStorage.getItem('fcloud-theme-v2')).toBe('light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('index.html 首屏脚本只认 saved dark，不再看 prefers-color-scheme', () => {
    const html = readFileSync('index.html', 'utf8');
    expect(html).not.toContain('prefers-color-scheme');
    expect(html).toContain("localStorage.getItem('fcloud-theme-v2') === 'dark'");
  });
});
