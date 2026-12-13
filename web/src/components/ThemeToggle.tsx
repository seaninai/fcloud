// 主题切换（issue 要求：暗色/亮色，右上角可切换，颜色用 CSS 变量统一管理）。
// 存到 localStorage('fcloud-theme-v2')，index.html 里的内联脚本会在首屏读它，避免闪一下。
//
// 默认浅色：没有保存过、值非法、localStorage 不可用，一律 light；不再跟随系统，
// 否则「系统深色 + 用户没选过」会在首屏先黑再白，且与工作台默认值不一致。
//
// 为什么换 key：旧版本首屏会把「系统深色」自动写进 'fcloud-theme'，无法区分
// 「用户主动选深色」和「只是系统深色」。升级后忽略旧 key 一次，默认回到浅色；
// 用户此后选深色会写新 key，刷新后保持。
import { useCallback, useEffect, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import { useI18n } from '../i18n.js';

export type Theme = 'light' | 'dark';

const STORAGE_KEY = 'fcloud-theme-v2';
const LEGACY_STORAGE_KEY = 'fcloud-theme';

export function readTheme(): Theme {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

export function applyTheme(theme: Theme): void {
  document.documentElement.classList.toggle('dark', theme === 'dark');
  try {
    localStorage.setItem(STORAGE_KEY, theme);
    // 清掉旧版本的自动值，避免以后又有人读回旧的 dark
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  } catch {
    /* 隐私模式下 localStorage 可能不可写，本次会话内仍然生效 */
  }
}

export function ThemeToggle(): React.JSX.Element {
  const [theme, setTheme] = useState<Theme>(readTheme);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const toggle = useCallback(() => setTheme((t) => (t === 'dark' ? 'light' : 'dark')), []);
  const { t } = useI18n();
  const label = t(theme === 'dark' ? 'theme.toLight' : 'theme.toDark');

  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={label}
      title={label}
      className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-line text-fg-muted transition-colors hover:bg-surface-2 hover:text-fg"
    >
      {theme === 'dark' ? <Sun className="h-4 w-4" aria-hidden /> : <Moon className="h-4 w-4" aria-hidden />}
    </button>
  );
}
