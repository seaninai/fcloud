import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ThemeToggle } from './ThemeToggle.js';
import { FcMark } from './FcMark.js';

/**
 * 顶栏（issue #34：与首页导航同一视觉——F✓C 标志 + fcloud 字标）。
 *
 * 375px 下可用宽度约 335px：标志 24 + 字标 ~62 + 右侧动作 + 主题 36，
 * 所以右侧文案在手机上用短版，桌面再显示完整文案。
 */
export function SiteHeader({ right }: { right?: ReactNode }): React.JSX.Element {
  return (
    <header className="border-b border-line">
      <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-5 py-3 sm:py-4">
        <Link to="/" className="flex shrink-0 items-center gap-2.5 text-fg no-underline">
          <FcMark className="h-6 w-6" />
          <span className="font-mono text-[15px] font-medium tracking-tight">fcloud</span>
        </Link>
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          {right}
          <ThemeToggle />
        </div>
      </div>
    </header>
  );
}

/** 页面统一的内容容器：控制行宽，留白多。 */
export function Container({ children, className = '' }: { children: ReactNode; className?: string }): React.JSX.Element {
  return <div className={`mx-auto w-full max-w-5xl px-5 ${className}`}>{children}</div>;
}
