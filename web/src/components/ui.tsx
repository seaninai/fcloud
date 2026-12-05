import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

type Variant = 'primary' | 'secondary' | 'ghost';

// primary 用金色渐变（与首页「生成」按钮同一套，定义在 theme.css 的 .btn-gold）；
// secondary / ghost 保持发丝描边风格。
const variantClasses: Record<Variant, string> = {
  primary: 'btn-gold',
  secondary: 'btn-outline',
  ghost: 'text-fg-muted hover:bg-surface-2 hover:text-fg',
};

export function buttonClass(variant: Variant = 'primary', extra = ''): string {
  return [
    'inline-flex items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-medium transition',
    'disabled:cursor-not-allowed disabled:opacity-50',
    variantClasses[variant],
    extra,
  ]
    .filter(Boolean)
    .join(' ');
}

/** 链接伪装成按钮：SPA 内部跳转传 to，外链传 href。 */
export function ButtonLink({
  to,
  href,
  variant = 'primary',
  children,
  className = '',
}: {
  to?: string;
  href?: string;
  variant?: Variant;
  children: ReactNode;
  className?: string;
}): React.JSX.Element {
  const cls = buttonClass(variant, className);
  if (to) {
    return (
      <Link to={to} className={cls}>
        {children}
      </Link>
    );
  }
  return (
    <a href={href} className={cls}>
      {children}
    </a>
  );
}

/** 表单字段：标签 + 输入 + 错误文案（错误用 aria-describedby 关联，屏幕阅读器能读到）。 */
export function Field({
  id,
  label,
  error,
  children,
  hint,
}: {
  id: string;
  label: string;
  error?: string;
  hint?: string;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-[13px] font-medium text-fg">
        {label}
      </label>
      {children}
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-[13px] text-fg-subtle">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

// 输入框聚焦态用金色描边 + 淡金光晕（定义在 theme.css 的 .input-themed）；
// aria-invalid 时转为红色描边（错误提示不用金色，issue #34 要求）。
export const inputClass = 'input-themed';

/** 表单顶部的整体错误条（例如「邀请码无效」）。红色语义色，不用金色。 */
export function FormAlert({ message }: { message?: string }): React.JSX.Element | null {
  if (!message) return null;
  return (
    <div
      role="alert"
      className="rounded-lg border border-danger/40 bg-danger/10 px-3.5 py-2.5 text-[13px] text-danger break-anywhere"
    >
      {message}
    </div>
  );
}
