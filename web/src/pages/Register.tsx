import { useState, type FormEvent } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { AuthLayout } from '../components/AuthLayout.js';
import { Field, FormAlert, inputClass, buttonClass } from '../components/ui.js';
import { ApiRequestError, api, validateRegisterForm, type FieldErrors } from '../api.js';

/**
 * 注册页（issue #34：与首页同一视觉）：邀请码 + 邮箱 + 密码 + 确认密码。
 * 前端校验（邮箱格式、密码 ≥ 8 位、两次一致）先给即时反馈，
 * 后端错误（邀请码无效 / 邮箱已注册 / 频率限制）由 api.ts 转成中文后展示在表单顶部。
 * 只改样式与标记，校验与跳转逻辑保持原样。
 */
export function RegisterPage(): React.JSX.Element {
  const [inviteCode, setInviteCode] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);

  if (done) return <Navigate to="/app" replace />;

  async function onSubmit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setFormError(undefined);
    const fieldErrors = validateRegisterForm({ inviteCode, email, password, confirmPassword });
    setErrors(fieldErrors);
    if (Object.keys(fieldErrors).length > 0) return;

    setSubmitting(true);
    try {
      await api.register({ inviteCode: inviteCode.trim(), email: email.trim(), password });
      setDone(true);
    } catch (err) {
      setFormError(err instanceof ApiRequestError ? err.message : '注册失败，请稍后再试');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthLayout
      eyebrow="Join the beta"
      headline={
        <>
          说一句话，
          <br />
          得到一个<em className="not-italic text-gold">验收过</em>的网站。
        </>
      }
      blurb="fcloud 目前是邀请制内测。一个邀请码就能开通账号，额度够用来试几个想法。"
      headerRight={
        <Link
          to="/login"
          className="rounded-lg px-3 py-2 text-sm text-fg-muted transition-colors hover:bg-surface-2 hover:text-fg"
        >
          <span className="sm:hidden">登录</span>
          <span className="hidden sm:inline">已有账号，登录</span>
        </Link>
      }
      form={
        <>
          <h2 className="text-lg font-semibold tracking-tight text-fg">用邀请码注册</h2>
          <p className="mt-1 text-[13px] text-fg-muted">填好邀请码与账号信息就能开始。</p>

          <form onSubmit={onSubmit} className="mt-6 flex flex-col gap-4" noValidate>
            <FormAlert message={formError} />

            <Field id="inviteCode" label="邀请码" error={errors.inviteCode}>
              <input
                id="inviteCode"
                type="text"
                autoComplete="off"
                spellCheck={false}
                className={`${inputClass} font-mono tracking-wider`}
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value)}
                aria-invalid={errors.inviteCode ? true : undefined}
                aria-describedby={errors.inviteCode ? 'inviteCode-error' : undefined}
              />
            </Field>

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

            <Field id="password" label="密码" error={errors.password} hint="至少 8 位">
              <input
                id="password"
                type="password"
                autoComplete="new-password"
                className={inputClass}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                aria-invalid={errors.password ? true : undefined}
                aria-describedby={errors.password ? 'password-error' : 'password-hint'}
              />
            </Field>

            <Field id="confirmPassword" label="确认密码" error={errors.confirmPassword}>
              <input
                id="confirmPassword"
                type="password"
                autoComplete="new-password"
                className={inputClass}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                aria-invalid={errors.confirmPassword ? true : undefined}
                aria-describedby={errors.confirmPassword ? 'confirmPassword-error' : undefined}
              />
            </Field>

            <button type="submit" className={buttonClass('primary', 'mt-1 w-full')} disabled={submitting}>
              {submitting ? '注册中…' : '注册'}
            </button>
          </form>

          <p className="mt-5 border-t border-line-soft pt-4 text-[13px] text-fg-muted">
            已经有账号？
            <Link to="/login" className="ml-1 text-gold underline underline-offset-2 hover:text-gold-hi">
              去登录
            </Link>
          </p>
        </>
      }
    />
  );
}
