import { useEffect, useState, type FormEvent } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { AuthLayout } from '../components/AuthLayout.js';
import { Field, FormAlert, inputClass, buttonClass } from '../components/ui.js';
import { ApiRequestError, api, validateRegisterForm, type FieldErrors } from '../api.js';
import { I18nProvider, useI18n } from '../i18n.js';
import { AUTH_COPY } from './auth-copy.js';

/**
 * 注册页（issue #34：与首页同一视觉）：邀请码 + 邮箱 + 密码 + 确认密码。
 * 前端校验（邮箱格式、密码 ≥ 8 位、两次一致）先给即时反馈，
 * 后端错误（邀请码无效 / 邮箱已注册 / 频率限制）由 api.ts 转成中文后展示在表单顶部。
 * 只改样式与标记，校验与跳转逻辑保持原样。
 */
export function RegisterPage(): React.JSX.Element {
  return <I18nProvider><RegisterInner /></I18nProvider>;
}

function RegisterInner(): React.JSX.Element {
  const { lang } = useI18n();
  const c = AUTH_COPY[lang];
  const r = c.register;
  useEffect(() => { document.title = r.docTitle; }, [r]);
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
    const fieldErrors = validateRegisterForm({ inviteCode, email, password, confirmPassword }, lang);
    setErrors(fieldErrors);
    if (Object.keys(fieldErrors).length > 0) return;

    setSubmitting(true);
    try {
      await api.register({ inviteCode: inviteCode.trim(), email: email.trim(), password });
      setDone(true);
    } catch (err) {
      setFormError(err instanceof ApiRequestError ? err.message : r.failed);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthLayout
      eyebrow="Join the beta"
      headline={
        <>
          {r.headlineA}
          <br />
          {r.headlineB}<em className="not-italic text-gold">{r.headlineEm}</em>{r.headlineC}
        </>
      }
      blurb={r.blurb}
      headerRight={
        <Link
          to="/login"
          className="rounded-lg px-3 py-2 text-sm text-fg-muted transition-colors hover:bg-surface-2 hover:text-fg"
        >
          <span className="sm:hidden">{r.loginShort}</span>
          <span className="hidden sm:inline">{r.loginLong}</span>
        </Link>
      }
      form={
        <>
          <h2 className="text-lg font-semibold tracking-tight text-fg">{r.title}</h2>
          <p className="mt-1 text-[13px] text-fg-muted">{r.sub}</p>

          <form onSubmit={onSubmit} className="mt-6 flex flex-col gap-4" noValidate>
            <FormAlert message={formError} />

            <Field id="inviteCode" label={r.invite} error={errors.inviteCode}>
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

            <Field id="email" label={c.email} error={errors.email}>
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

            <Field id="password" label={c.password} error={errors.password} hint={r.passwordHint}>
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

            <Field id="confirmPassword" label={r.confirm} error={errors.confirmPassword}>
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
              {submitting ? r.submitting : r.submit}
            </button>
          </form>

          <p className="mt-5 border-t border-line-soft pt-4 text-[13px] text-fg-muted">
            {r.hasAccount}
            <Link to="/login" className="ml-1 text-gold underline underline-offset-2 hover:text-gold-hi">
              {r.toLogin}
            </Link>
          </p>
        </>
      }
    />
  );
}
