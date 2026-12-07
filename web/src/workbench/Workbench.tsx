import { useCallback, useEffect, useRef, useState } from 'react';
import type { Conversation, TaskType } from '@fcloud/shared';
import { Brain, LayoutDashboard, LogOut, Menu, Moon, Plus, Sun } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, ApiRequestError, type ChatTurnRef } from '../api.js';
import { applyTheme, readTheme, type Theme } from '../components/ThemeToggle.js';
import { ConversationView } from './ConversationView.js';
import { MemorySettingsPage } from './memory-settings.js';
import { Composer, conversationName, EmptyState, LogoMark, SessionList } from './panels.js';
import type { TemplateKind } from './templates.js';
import './workbench.css';

type Submission = Awaited<ReturnType<typeof api.submitMessage>>;

interface WorkbenchProps {
  email: string;
  isAdmin?: boolean;
  onLogout?: () => void;
  onUnauthorized: () => void;
}

const NEW = 'new';

export function Workbench({ email, isAdmin = false, onLogout, onUnauthorized }: WorkbenchProps): React.JSX.Element {
  const [params, setParams] = useSearchParams();
  const [conversations, setConversations] = useState<Conversation[] | null>(null);
  const [loadError, setLoadError] = useState<string>();
  const [listAttempt, setListAttempt] = useState(0);
  const [error, setError] = useState<string>();
  const [drawer, setDrawer] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [pickerRequest, setPickerRequest] = useState<{ kind: TemplateKind; n: number }>();
  /** issue #82：新对话是否无痕（只在新建会话时生效；已有会话按会话自身的 incognito 走）。 */
  const [incognitoState, setIncognito] = useState(false);
  const [showMemory, setShowMemory] = useState(false);
  const mutating = useRef(false);
  const submissions = useRef(new Map<string, Promise<Submission>>());
  // 新建会话时第一条消息若走了对话回合（#43），留给 ConversationView 载入后接着订阅
  const turns = useRef(new Map<string, ChatTurnRef>());

  const wanted = params.get('conversation');
  const selected = wanted === NEW ? undefined
    : conversations?.find((conversation) => conversation.id === wanted) ?? conversations?.[0];
  const selectedId = selected?.id ?? null;

  useEffect(() => { applyTheme(theme); }, [theme]);

  const describeRequestError = useCallback((cause: unknown, fallback: string): string => {
    if (cause instanceof ApiRequestError && cause.status === 401) onUnauthorized();
    return cause instanceof ApiRequestError ? cause.message : fallback;
  }, [onUnauthorized]);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(undefined);
    void api.conversations(controller.signal).then(({ conversations }) => {
      if (!controller.signal.aborted) setConversations(conversations);
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setLoadError(describeRequestError(cause, '无法加载会话列表，请重试。'));
    });
    return () => controller.abort();
  }, [describeRequestError, listAttempt]);

  // URL 里记住当前会话，刷新后还在原处
  useEffect(() => {
    if (!conversations || wanted === NEW || wanted === selectedId) return;
    const next = new URLSearchParams(params);
    if (selectedId) next.set('conversation', selectedId);
    else next.delete('conversation');
    setParams(next, { replace: true });
  }, [conversations, params, selectedId, setParams, wanted]);

  // 抽屉打开时 Esc 关闭
  useEffect(() => {
    if (!drawer && !previewOpen) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      if (drawer) setDrawer(false);
      else if (window.matchMedia('(max-width: 820px)').matches) setPreviewOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer, previewOpen]);

  const select = useCallback((id: string) => {
    // 预审第 1 条：选会话 / 点「新对话」都退出记忆设置页，否则主区一直停在设置页
    setShowMemory(false);
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set('conversation', id);
      return next;
    });
    setDrawer(false);
    setError(undefined);
  }, [setParams]);

  async function remove(conversation: Conversation): Promise<void> {
    if (mutating.current || !window.confirm(`删除会话「${conversationName(conversation)}」？`)) return;
    mutating.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await api.deleteConversation(conversation.id);
      setConversations((current) => current?.filter((item) => item.id !== conversation.id) ?? []);
    } catch (cause) {
      setError(describeRequestError(cause, '无法删除会话，请重试。'));
    } finally {
      mutating.current = false;
      setBusy(false);
    }
  }

  async function rename(conversation: Conversation, title: string): Promise<void> {
    try {
      const { conversation: next } = await api.renameConversation(conversation.id, title);
      setConversations((current) => current?.map((item) => item.id === next.id ? next : item) ?? []);
    } catch (cause) {
      if (cause instanceof ApiRequestError && cause.status === 401) onUnauthorized();
      throw cause;
    }
  }

  const load = useCallback(async (id: string, signal: AbortSignal) => {
    // 新建任务时会话刚建好、消息还在提交中：等它落库再加载，避免看到空会话。
    await submissions.current.get(id)?.catch(() => undefined);
    signal.throwIfAborted();
    return api.conversation(id, signal);
  }, []);

  const submit = useCallback((id: string, text: string, type?: TaskType): Promise<Submission> => {
    const submission = api.submitMessage(id, text, type).then((result) => {
      if (result.turn) turns.current.set(id, result.turn);
      setConversations((current) => {
        const conversation = current?.find((item) => item.id === id);
        if (!current || !conversation) return current;
        const updatedAt = result.message.createdAt > conversation.updatedAt ? result.message.createdAt : conversation.updatedAt;
        return [{ ...conversation, updatedAt }, ...current.filter((item) => item.id !== id)];
      });
      return result;
    }).finally(() => {
      if (submissions.current.get(id) === submission) submissions.current.delete(id);
    });
    submissions.current.set(id, submission);
    return submission;
  }, []);

  // 新任务：第一次发送时才建会话，标题取任务描述开头
  // incognito（issue #82）：无痕会话——不读不写记忆、也不被搜索过去对话
  const startTask = useCallback(async (text: string, type?: TaskType, incognito = false): Promise<boolean> => {
    if (mutating.current) return false;
    mutating.current = true;
    setError(undefined);
    try {
      const title = text.replace(/\s+/g, ' ').trim().slice(0, 24);
      // 非无痕时不传第二个参数（保持「新建会话只带 title」的老调用形状）
      const { conversation } = incognito
        ? await api.createConversation(title, true)
        : await api.createConversation(title);
      // 预审第 4 条：会话建好后开关复位为关闭，否则下一次新对话会悄悄也是无痕
      if (incognito) setIncognito(false);
      setConversations((current) => [conversation, ...(current ?? [])]);
      void submit(conversation.id, text, type).catch((cause: unknown) => {
        setError(describeRequestError(cause, '无法发送消息，请重试。'));
      });
      select(conversation.id);
      return true;
    } catch (cause) {
      setError(describeRequestError(cause, '无法新建对话，请重试。'));
      return false;
    } finally {
      mutating.current = false;
    }
  }, [describeRequestError, select, submit]);

  const claimTurn = useCallback((id: string): ChatTurnRef | undefined => {
    const turn = turns.current.get(id);
    turns.current.delete(id);
    return turn;
  }, []);

  const onActive = useCallback((id: string, active: boolean) => {
    setRunningId((current) => active ? id : current === id ? null : current);
  }, []);
  const openDrawer = useCallback(() => setDrawer(true), []);
  /** 侧栏的「记忆设置」：手机布局里侧栏是抽屉，打开设置页后要让出主区，否则挡住整页（线上窄屏反馈）。 */
  const toggleMemory = useCallback(() => {
    setShowMemory((value) => !value);
    setDrawer(false);
  }, []);

  const isDraft = conversations !== null && !selected;

  /** 新对话的无痕开关（Composer 用）。 */
  const incognito = { value: incognitoState, onChange: setIncognito };
  /** 从「已用记忆」小标里删一条记忆：成功 / 失败都交给 MemorySources 处理（失败要给人话，预审第 3 条） */
  const deleteMemory = useCallback(async (id: number): Promise<void> => {
    try {
      await api.deleteMemory(id);
    } catch (cause) {
      // 会话过期同样回登录页（和其它页面一致），再原样抛给 MemorySources 显示文案
      if (cause instanceof ApiRequestError && cause.status === 401) onUnauthorized();
      throw cause;
    }
  }, [onUnauthorized]);

  return (
    <div className={`wb${drawer ? ' drawer' : ''}${previewOpen ? ' pv' : ''}`}>
      <div className="wb-ambient" aria-hidden />
      <aside className="wb-side glass-side" aria-label="侧栏">
        <Link to="/" className="wb-brand">
          <LogoMark size={20} />
          <span>fcloud</span>
          <small>云端 FinalCheck</small>
        </Link>
        <button type="button" className="wb-new glass-row" disabled={!conversations} onClick={() => select(NEW)}>
          <Plus size={15} aria-hidden /> 新对话
        </button>
        <div className="wb-sec">最近</div>
        {conversations ? (
          <SessionList
            conversations={conversations} selectedId={selectedId} runningId={runningId} busy={busy}
            onSelect={select} onDelete={(conversation) => void remove(conversation)} onRename={rename}
          />
        ) : loadError ? (
          <div style={{ padding: '4px 10px' }}>
            <p className="wb-alert">{loadError}</p>
            <button type="button" className="btn-ghost" style={{ marginTop: 8, height: 28, padding: '0 10px', fontSize: 12 }} onClick={() => setListAttempt((v) => v + 1)}>重新加载</button>
          </div>
        ) : (
          <div role="status" aria-label="正在加载会话" style={{ padding: '6px 10px', display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="wb-sk" style={{ width: '80%' }} />
            <div className="wb-sk" style={{ width: '62%' }} />
            <div className="wb-sk" style={{ width: '70%' }} />
          </div>
        )}
        <div className="wb-foot">
          <div className="wb-me" title={email}>
            <span className="wb-av">{email.slice(0, 1)}</span>
            <span>{email}</span>
          </div>
          {/* issue #82：设置 → 记忆（两个开关 + 条目增删）；手机抽屉里点完要收起抽屉 */}
          <button
            type="button" className="icon-btn" aria-label="记忆设置" title="记忆设置"
            aria-pressed={showMemory} onClick={toggleMemory}
          >
            <Brain size={15} aria-hidden />
          </button>
          {isAdmin && (
            <Link to="/admin" className="icon-btn" aria-label="管理后台" title="管理后台"><LayoutDashboard size={15} aria-hidden /></Link>
          )}
          <button
            type="button" className="icon-btn" onClick={() => setTheme((t) => t === 'dark' ? 'light' : 'dark')}
            aria-label={theme === 'dark' ? '切换到亮色模式' : '切换到暗色模式'} title={theme === 'dark' ? '亮色' : '暗色'}
          >
            {theme === 'dark' ? <Sun size={15} aria-hidden /> : <Moon size={15} aria-hidden />}
          </button>
          {onLogout && (
            <button type="button" className="icon-btn" aria-label="登出" title="登出" onClick={onLogout}><LogOut size={15} aria-hidden /></button>
          )}
        </div>
      </aside>
      <button type="button" className="wb-scrim" aria-label="关闭" tabIndex={-1} onClick={() => { setDrawer(false); setPreviewOpen(false); }} />

      {showMemory ? (
        <MemorySettingsPage onUnauthorized={onUnauthorized} />
      ) : selected ? (
        <ConversationView
          key={selected.id} id={selected.id} title={conversationName(selected)} load={load} submit={submit} claimTurn={claimTurn}
          onMenu={openDrawer} previewOpen={previewOpen} setPreviewOpen={setPreviewOpen} onActive={onActive}
          onDeleteMemory={deleteMemory}
          onUnauthorized={onUnauthorized}
        />
      ) : (
        <main className="wb-main">
          <header className="wb-hdr">
            <button type="button" className="icon-btn only-m" aria-label="打开会话列表" onClick={openDrawer}><Menu size={18} aria-hidden /></button>
            <h1>新对话</h1>
          </header>
          <div className="wb-scroll">
            <div className="wb-thread">
              {isDraft ? <EmptyState onPick={(kind) => setPickerRequest({ kind, n: Date.now() })} /> : (
                <div role="status" aria-label="正在加载工作台" className="wb-center">
                  <span className="wb-dots"><i /><i /><i /></span>
                </div>
              )}
            </div>
          </div>
          <div className="wb-dock">
            {error && <p className="wb-alert wb-send-err" role="alert">{error}</p>}
            <Composer disabled={!isDraft} running={false} stopping={false} onSend={(text, incog) => startTask(text, undefined, incog)} onStop={() => undefined} pickerRequest={pickerRequest} incognito={incognito} />
          </div>
        </main>
      )}
      {selected && error && (
        <p className="wb-alert wb-toast" role="alert" onClick={() => setError(undefined)}>{error}</p>
      )}
    </div>
  );
}
