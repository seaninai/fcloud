import { useCallback, useEffect, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { SiteHeader, Container } from '../components/SiteHeader.js';
import { FormAlert } from '../components/ui.js';
import { api, ApiRequestError, type AuthUserResponse } from '../api.js';
import { Workbench } from '../workbench/Workbench.js';

type State =
  | { kind: 'loading' }
  | { kind: 'signedIn'; user: AuthUserResponse['user'] }
  | { kind: 'signedOut' }
  | { kind: 'error'; message: string };

export function AppPage(): React.JSX.Element {
  const navigate = useNavigate();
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
        else setState({ kind: 'error', message: err instanceof ApiRequestError ? err.message : '加载失败' });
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
            ? <p role="status" className="text-sm text-fg-muted">正在加载…</p>
            : <FormAlert message={state.message} />}
        </Container>
      </main>
    </div>
  );
}
