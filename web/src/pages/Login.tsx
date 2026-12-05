import { useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { AuthLayout } from '../components/AuthLayout.js';
import { Field, FormAlert, inputClass, buttonClass } from '../components/ui.js';
import { ApiRequestError, api, validateLoginForm, type FieldErrors } from '../api.js';

/**
 * 登录页（issue #34：与首页同一视觉）。
 * 成功 → 跳 /app（如果是从别的页面被踢回来的，回到原来那个地址）。
 * 只改样式与标记，校验与跳转逻辑保持原样。
 */
export function LoginPage(): React.JSX.Element {
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);

  if (done) {
    const from = (location.state as { from?: string } | null)?.from ?? '/app';
    return <Navigate to={from} replace />;
  }

  async function onSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setFormError(undefined);
    const fieldErrors = validateLoginForm({ email, password });
    setErrors(fieldErrors);
    if (Object.keys(fieldErrors).length > 0) return;

    setSubmitting(true);
    try {
      await api.login({ email: email.trim(), password });
      setDone(true);
    } catch (err) {
      // 后端统一返回 { error: { code, message } }，api.ts 已经转成中文
      setFormError(err instanceof ApiRequestError ? err.message : '登录失败，请稍后再试');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthLayout
      eyebrow="Sign in"
      headline={
        <>
          欢迎回来，
          <br />
          继续<em className="not-italic text-gold">验收过</em>的创作。
        </>
      }
      blurb="用注册时的邮箱和密码登录。你的会话、任务与产物都还在原处。"
      headerRight={
        <Link
          to="/register"
          className="rounded-lg px-3 py-2 text-sm text-fg-muted transition-colors hover:bg-surface-2 hover:text-fg"
        >
          <span className="sm:hidden">注册</span>
          <span className="hidden sm:inline">用邀请码注册</span>
        </Link>
      }
      form={
        <>
          <h2 className="text-lg font-semibold tracking-tight text-fg">登录</h2>
          <p className="mt-1 text-[13px] text-fg-muted">还没有账号？先找一个邀请码。</p>

          <form onSubmit={onSubmit} className="mt-6 flex flex-col gap-4" noValidate>
            <FormAlert message={formError} />
            <Field id="email" label="邮箱" error={errors.email}>
              <input
                id="email"
                type="email"
                autoComplete="email"
                className={inputClass}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                aria-invalid={errors.email ? true : undefined}
                aria-describedby={errors.email ? 'email-error' : undefined}
              />
            </Field>
            <Field id="password" label="密码" error={errors.password}>
              <input
                id="password"
                type="password"
                autoComplete="current-password"
                className={inputClass}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                aria-invalid={errors.password ? true : undefined}
                aria-describedby={errors.password ? 'password-error' : undefined}
              />
            </Field>
            <button type="submit" className={buttonClass('primary', 'mt-1 w-full')} disabled={submitting}>
              {submitting ? '登录中…' : '登录'}
            </button>
          </form>

          <p className="mt-5 border-t border-line-soft pt-4 text-[13px] text-fg-muted">
            还没有账号？
            <Link to="/register" className="ml-1 text-gold underline underline-offset-2 hover:text-gold-hi">
              用邀请码注册
            </Link>
          </p>
        </>
      }
    />
  );
}
