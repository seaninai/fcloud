import { useCallback, useEffect, useRef, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { SiteHeader, Container } from '../components/SiteHeader.js';
import { FormAlert } from '../components/ui.js';
import { api, ApiRequestError, type AuthUserResponse } from '../api.js';
import { I18nProvider, useI18n } from '../i18n.js';
import { Workbench } from '../workbench/Workbench.js';

type State =
  | { kind: 'loading' }
  | { kind: 'signedIn'; user: AuthUserResponse['user'] }
  | { kind: 'signedOut' }
  | { kind: 'error'; message: string };

export function AppPage(): React.JSX.Element {
  // 语言状态挂在 Workbench 之上：切换语言只让子树重渲染，会话与 SSE 不受影响
  return <I18nProvider><AppPageInner /></I18nProvider>;
}

function AppPageInner(): React.JSX.Element {
  const navigate = useNavigate();
  const { t } = useI18n();
  // 语言只影响文案：用 ref 取最新 t，切换语言不让 /api/me 重新请求、也不重挂载工作台
  const tRef = useRef(t);
  tRef.current = t;
  const [state, setState] = useState<State>({ kind: 'loading' });
  const onUnauthorized = useCallback(() => setState({ kind: 'signedOut' }), []);

  useEffect(() => {
    let cancelled = false;
    api
      .me()
      .then((res) => {
        if (!cancelled) setState({ kind: 'signedIn', user: res.user });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // 401 = 没登录（正常情况，跳登录页）；其他错误要能看见
        if (err instanceof ApiRequestError && err.status === 401) setState({ kind: 'signedOut' });
        else setState({ kind: 'error', message: err instanceof ApiRequestError ? err.message : tRef.current('app.loadFailed') });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (state.kind === 'signedOut') return <Navigate to="/login" replace state={{ from: '/app' }} />;

  async function onLogout(): Promise<void> {
    try {
      await api.logout();
    } finally {
      navigate('/login', { replace: true });
    }
  }

  if (state.kind === 'signedIn') {
    return (
      <Workbench
        email={state.user.email} isAdmin={state.user.role === 'admin'}
        onLogout={() => void onLogout()} onUnauthorized={onUnauthorized}
      />
    );
  }

  return (
    <div className="flex h-dvh flex-col">
      <SiteHeader />
      <main className="flex-1">
        <Container className="py-16">
          {state.kind === 'loading'
            ? <p role="status" className="text-sm text-fg-muted">{t('app.loading')}</p>
            : <FormAlert message={state.message} />}
        </Container>
      </main>
    </div>
  );
}
