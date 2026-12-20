import { useCallback, useEffect, useRef, useState } from 'react';
import type { Conversation, TaskType } from '@fcloud/shared';
import { LayoutDashboard, LogOut, Menu, Moon, PanelLeftClose, PanelLeftOpen, Plus, Search, Settings, ShieldCheck, Sun, X } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, ApiRequestError, type ChatTurnRef } from '../api.js';
import { anyRunning, markAllFinishedSeen, mergeActivity, readSeen, sessionDot, writeSeen } from './session-dots.js';
import { applyTheme, readTheme, type Theme } from '../components/ThemeToggle.js';
import { useI18n, type MessageKey } from '../i18n.js';
import { ConversationView } from './ConversationView.js';
import { ConfirmDialog } from './dialog.js';
import { SettingsPage } from './memory-settings.js';
import { Composer, conversationName, EmptyState, LogoMark, RenameDialog, SessionList } from './panels.js';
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
/** 折叠状态的存储键（和主题一样放 localStorage，刷新后保持）。 */
const SIDEBAR_KEY = 'fcloud-sidebar-collapsed';

/** 读折叠状态；localStorage 不可用（隐私模式）时按展开处理。 */
function readSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_KEY) === '1';
  } catch {
    return false;
  }
}

/** 快捷键提示里的修饰键：Mac 显示 ⌘，其它显示 Ctrl。 */
const SHORTCUT_MOD = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl ';

export function Workbench({ email, isAdmin = false, onLogout, onUnauthorized }: WorkbenchProps): React.JSX.Element {
  const { lang, t } = useI18n();
  // 错误兜底文案要跟语言走，但回调本身保持稳定（避免切语言时重订阅 SSE）
  const tRef = useRef(t);
  tRef.current = t;
  const [params, setParams] = useSearchParams();
  const [conversations, setConversations] = useState<Conversation[] | null>(null);
  const [loadError, setLoadError] = useState<string>();
  const [listAttempt, setListAttempt] = useState(0);
  const [error, setError] = useState<string>();
  const [drawer, setDrawer] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);
  /** 3.15.10 侧栏状态点：看过哪个结局（会话 id → 任务 id），存在浏览器本地。 */
  const storedSeen = useRef(readSeen());
  const [seen, setSeen] = useState<Record<string, string>>(() => storedSeen.current ?? {});
  const [busy, setBusy] = useState(false);
  const [theme, setTheme] = useState<Theme>(readTheme);
  /** 折叠左侧会话栏（只在宽屏生效；窄屏是抽屉，另有开关逻辑）。 */
  const [collapsed, setCollapsed] = useState<boolean>(readSidebarCollapsed);
  const [pickerRequest, setPickerRequest] = useState<{ kind: TemplateKind; n: number }>();
  /** 待删除的会话：确认弹窗打开后才真正调 DELETE，不再用原生确认框。 */
  const [pendingDelete, setPendingDelete] = useState<Conversation>();
  const [deleteError, setDeleteError] = useState<string>();
  /** 待重命名的会话：弹窗挂在 Workbench 根部，避免被侧栏的 backdrop-filter 裁住。 */
  const [pendingRename, setPendingRename] = useState<Conversation>();
  /** issue #82：新对话是否无痕（只在新建会话时生效；已有会话按会话自身的 incognito 走）。 */
  const [incognitoState, setIncognito] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const mutating = useRef(false);
  const submissions = useRef(new Map<string, Promise<Submission>>());
  // 新建会话时第一条消息若走了对话回合（#43），留给 ConversationView 载入后接着订阅
  const turns = useRef(new Map<string, ChatTurnRef>());

  const wanted = params.get('conversation');
  const selected = wanted === NEW ? undefined
    : conversations?.find((conversation) => conversation.id === wanted) ?? conversations?.[0];
  const selectedId = selected?.id ?? null;

  useEffect(() => { applyTheme(theme); }, [theme]);
  // 折叠状态落盘，刷新 / 重开页面后保持
  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_KEY, collapsed ? '1' : '0');
    } catch {
      /* 隐私模式下写不进去：折叠只在本次生效 */
    }
  }, [collapsed]);
  // 语言切换时同步浏览器标题（只影响 /app，落地页标题仍由 index.html 决定）
  useEffect(() => { document.title = t('app.title'); }, [t, lang]);

  const describeRequestError = useCallback((cause: unknown, fallbackKey: MessageKey): string => {
    if (cause instanceof ApiRequestError && cause.status === 401) onUnauthorized();
    return cause instanceof ApiRequestError ? cause.message : tRef.current(fallbackKey);
  }, [onUnauthorized]);

  useEffect(() => {
    const controller = new AbortController();
    setLoadError(undefined);
    void api.conversations(controller.signal).then(({ conversations }) => {
      if (!controller.signal.aborted) setConversations(conversations);
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setLoadError(describeRequestError(cause, 'wb.loadSessionsFailed'));
    });
    return () => controller.abort();
  }, [describeRequestError, listAttempt]);

  // 3.15.10 第一次用（本地没有记录）：已有的历史结局都算看过，不然所有做完的会话一片绿点
  useEffect(() => {
    if (!conversations || storedSeen.current !== null) return;
    const next = markAllFinishedSeen(conversations, {});
    storedSeen.current = next;
    setSeen(next);
    writeSeen(next);
  }, [conversations]);

  // 3.15.10 正在看的会话：它的结局算看过（点开就消失）
  const selectedActivity = selected?.activity;
  useEffect(() => {
    if (!selectedId || !selectedActivity || selectedActivity.state === 'running' || !selectedActivity.taskId) return;
    const taskId = selectedActivity.taskId;
    setSeen((current) => {
      if (current[selectedId] === taskId) return current;
      const next = { ...current, [selectedId]: taskId };
      writeSeen(next);
      return next;
    });
  }, [selectedId, selectedActivity]);

  // 3.15.10 只刷新状态点：拉一次列表，只合并 activity，不动标题 / 顺序 / 本地新建的会话
  const refreshActivity = useCallback(async () => {
    try {
      const { conversations: fresh } = await api.conversations();
      setConversations((current) => current ? mergeActivity(current, fresh) : current);
    } catch {
      /* 刷新状态失败不打扰用户，下一轮再试 */
    }
  }, []);
  // 当前会话开始 / 结束工作时立刻刷新一次：切走后后台还在跑的会话也能马上亮点
  useEffect(() => { void refreshActivity(); }, [runningId, refreshActivity]);
  // 有会话在跑时每 5 秒刷新一次状态；都停了就不再轮询
  const polling = anyRunning(conversations, runningId);
  useEffect(() => {
    if (!polling) return;
    const timer = window.setInterval(() => { if (!document.hidden) void refreshActivity(); }, 5000);
    return () => window.clearInterval(timer);
  }, [polling, refreshActivity]);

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
    // 预审第 1 条：选会话 / 点「新对话」都退出设置页，否则主区一直停在设置页
    setShowSettings(false);
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set('conversation', id);
      return next;
    });
    setDrawer(false);
    setError(undefined);
  }, [setParams]);

  /** 会话行「更多 → 删除」：先打开确认弹窗，确认后才发请求。 */
  const requestDelete = useCallback((conversation: Conversation) => {
    if (mutating.current) return;
    setDeleteError(undefined);
    setPendingDelete(conversation);
  }, []);

  const confirmDelete = useCallback(async (): Promise<void> => {
    if (!pendingDelete || mutating.current) return;
    mutating.current = true;
    setBusy(true);
    setDeleteError(undefined);
    const target = pendingDelete;
    try {
      await api.deleteConversation(target.id);
      const current = conversations ?? [];
      const index = current.findIndex((item) => item.id === target.id);
      const remaining = current.filter((item) => item.id !== target.id);
      setConversations(remaining);
      setPendingDelete(undefined);
      // 删的是当前会话：选列表里下一个，没有下一个就退回草稿（URL 同步由 select 负责）
      if (target.id === selectedId) {
        const next = remaining[Math.min(Math.max(index, 0), remaining.length - 1)];
        select(next?.id ?? NEW);
      }
    } catch (cause) {
      setDeleteError(describeRequestError(cause, 'wb.deleteError'));
    } finally {
      mutating.current = false;
      setBusy(false);
    }
  }, [conversations, describeRequestError, pendingDelete, select, selectedId]);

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

  const submit = useCallback((id: string, text: string, type?: TaskType, uploadIds?: string[], replaceMessageId?: number): Promise<Submission> => {
    // 没有附件时保持老调用形状（id, text, type），避免多传一个 undefined
    const pending = replaceMessageId !== undefined
      ? api.submitMessage(id, text, type, uploadIds, replaceMessageId)
      : uploadIds?.length
        ? api.submitMessage(id, text, type, uploadIds)
        : api.submitMessage(id, text, type);
    const submission = pending.then((result) => {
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

  // 2.8.0 会话自动命名：首条消息后 api 在后台让模型起标题。这里按退避间隔拉几次列表，
  // 标题一变就只替换这条会话的 title（不动排序 / updatedAt），侧栏 TypedTitle 负责逐字打出来。
  const titleTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => () => { for (const timer of titleTimers.current) clearTimeout(timer); }, []);
  const watchTitle = useCallback((id: string, provisional: string) => {
    const delays = [1500, 2500, 4000, 6000, 9000, 14000];
    const attempt = (index: number): void => {
      if (index >= delays.length) return;
      const timer = setTimeout(() => {
        titleTimers.current.delete(timer);
        void api.conversations().then(({ conversations: latest }) => {
          const fresh = latest.find((item) => item.id === id);
          if (!fresh) return;
          if (fresh.title !== provisional) {
            setConversations((current) => current?.map((item) => item.id === id ? { ...item, title: fresh.title } : item) ?? current);
            return;
          }
          attempt(index + 1);
        }).catch(() => attempt(index + 1));
      }, delays[index]);
      titleTimers.current.add(timer);
    };
    attempt(0);
  }, []);

  // 新任务：第一次发送时才建会话，标题取任务描述开头（临时标题，随后由模型自动命名替换）
  // incognito（issue #82）：无痕会话——不读不写记忆、也不被搜索过去对话
  // uploadIds（2026-12）：附件已经在输入框里直传完成，这里只把 id 随消息提交
  const startTask = useCallback(async (text: string, type?: TaskType, incognito = false, uploadIds?: string[]): Promise<boolean> => {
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
      // 没有附件时保持老调用形状（id, text, type），避免多传一个 undefined
      const submission = uploadIds?.length
        ? submit(conversation.id, text, type, uploadIds)
        : submit(conversation.id, text, type);
      void submission.catch((cause: unknown) => {
        setError(describeRequestError(cause, 'conv.sendFailed'));
      });
      select(conversation.id);
      watchTitle(conversation.id, conversation.title);
      return true;
    } catch (cause) {
      setError(describeRequestError(cause, 'conv.newFailed'));
      return false;
    } finally {
      mutating.current = false;
    }
  }, [describeRequestError, select, submit, watchTitle]);

  const claimTurn = useCallback((id: string): ChatTurnRef | undefined => {
    const turn = turns.current.get(id);
    turns.current.delete(id);
    return turn;
  }, []);

  const onActive = useCallback((id: string, active: boolean) => {
    setRunningId((current) => active ? id : current === id ? null : current);
  }, []);
  const openDrawer = useCallback(() => setDrawer(true), []);
  /** 侧栏底部的「设置」：手机布局里侧栏是抽屉，打开设置页后要让出主区，否则挡住整页（线上窄屏反馈）。 */
  const toggleSettings = useCallback(() => {
    setShowSettings((value) => !value);
    setDrawer(false);
  }, []);

  const isDraft = conversations !== null && !selected;

  // 2.9.0：侧栏搜索会话（按标题）+ 快捷键：⌘/Ctrl+K 搜索，⌘/Ctrl+Shift+O 新对话
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement>(null);
  const q = query.trim().toLowerCase();
  const shown = conversations && q ? conversations.filter((item) => conversationName(item, lang).toLowerCase().includes(q)) : conversations;
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key === 'k' && !event.shiftKey) {
        event.preventDefault();
        setShowSettings(false);
        if (window.matchMedia('(max-width: 820px)').matches) setDrawer(true);
        requestAnimationFrame(() => { searchRef.current?.focus(); searchRef.current?.select(); });
      } else if (key === 'o' && event.shiftKey) {
        event.preventDefault();
        if (conversations) select(NEW);
      } else if (key === 'b' && !event.shiftKey) {
        // ⌘/Ctrl+B：折叠 / 展开左侧会话栏（和 FC 桌面端一致）
        event.preventDefault();
        setCollapsed((value) => !value);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [conversations, select]);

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
    <div className={`wb${drawer ? ' drawer' : ''}${previewOpen ? ' pv' : ''}${collapsed ? ' collapsed' : ''}`}>
      <div className="wb-ambient" aria-hidden />
      <aside className="wb-side glass-side" aria-label={t('wb.sidebar')}>
        <div className="wb-brand">
          <Link to="/" className="wb-brand-link">
            <LogoMark size={20} />
            <span>fcloud</span>
            <small>{t('wb.brandSub')}</small>
          </Link>
          <button
            type="button" className="icon-btn wb-collapse"
            aria-label={t('wb.collapseSidebar')}
            title={t('wb.collapseSidebarHint', { key: `${SHORTCUT_MOD}B` })}
            onClick={() => setCollapsed(true)}
          >
            <PanelLeftClose size={16} aria-hidden />
          </button>
        </div>
        <button type="button" className="wb-new glass-row" disabled={!conversations} onClick={() => select(NEW)} title={t('wb.newChatHint', { key: `${SHORTCUT_MOD}⇧O` })}>
          <Plus size={15} aria-hidden /> {t('wb.newChat')}
        </button>
        {conversations && conversations.length > 0 && (
          <label className="wb-ssearch">
            <Search size={14} strokeWidth={1.9} aria-hidden />
            <input
              ref={searchRef} type="search" value={query} placeholder={t('wb.searchChats')} aria-label={t('wb.searchChats')}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Escape') { setQuery(''); event.currentTarget.blur(); } }}
            />
            {query ? (
              <button type="button" className="clr" aria-label={t('wb.clearSearch')} onClick={() => { setQuery(''); searchRef.current?.focus(); }}><X size={13} aria-hidden /></button>
            ) : <kbd aria-hidden>{SHORTCUT_MOD}K</kbd>}
          </label>
        )}
        {shown && q && shown.length === 0 ? (
          <p className="wb-empty-list">{t('wb.noChatMatch', { q: query.trim() })}</p>
        ) : shown ? (
          <SessionList
            conversations={shown} selectedId={selectedId} dotFor={(conversation) => sessionDot(conversation, { runningId, selectedId, seen })} busy={busy}
            onSelect={select} onDelete={requestDelete} onRenameRequest={(conversation) => setPendingRename(conversation)}
          />
        ) : loadError ? (
          <div style={{ padding: '4px 10px' }}>
            <p className="wb-alert">{loadError}</p>
            <button type="button" className="btn-ghost" style={{ marginTop: 8, height: 30, padding: '0 12px', fontSize: 13 }} onClick={() => setListAttempt((v) => v + 1)}>{t('common.reload')}</button>
          </div>
        ) : (
          <div role="status" aria-label={t('wb.loadSessions')} style={{ padding: '6px 10px', display: 'flex', flexDirection: 'column', gap: 10 }}>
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
          {/* 设置 → 外观 / 语言 / 记忆 / 账户；手机抽屉里点完要收起抽屉 */}
          <button
            type="button" className="icon-btn" aria-label={t('wb.settings')} title={t('wb.settings')}
            aria-pressed={showSettings} onClick={toggleSettings}
          >
            <Settings size={16} aria-hidden />
          </button>
          <Link to="/security" className="icon-btn" aria-label={t('wb.securityAudit')} title={t('wb.securityAudit')}><ShieldCheck size={16} aria-hidden /></Link>
          {isAdmin && (
            <Link to="/admin" className="icon-btn" aria-label={t('wb.admin')} title={t('wb.admin')}><LayoutDashboard size={16} aria-hidden /></Link>
          )}
          <button
            type="button" className="icon-btn" onClick={() => setTheme((current) => current === 'dark' ? 'light' : 'dark')}
            aria-label={theme === 'dark' ? t('theme.toLight') : t('theme.toDark')}
            title={theme === 'dark' ? t('theme.light') : t('theme.dark')}
          >
            {theme === 'dark' ? <Sun size={16} aria-hidden /> : <Moon size={16} aria-hidden />}
          </button>
          {onLogout && (
            <button type="button" className="icon-btn" aria-label={t('wb.logout')} title={t('wb.logout')} onClick={onLogout}><LogOut size={16} aria-hidden /></button>
          )}
        </div>
      </aside>
      <button
        type="button" className="icon-btn wb-expand"
        aria-label={t('wb.expandSidebar')}
        title={t('wb.expandSidebarHint', { key: `${SHORTCUT_MOD}B` })}
        onClick={() => setCollapsed(false)}
      >
        <PanelLeftOpen size={16} aria-hidden />
      </button>
      <button type="button" className="wb-scrim" aria-label={t('common.close')} tabIndex={-1} onClick={() => { setDrawer(false); setPreviewOpen(false); }} />

      {/* 设置页不卸载会话：切语言时输入草稿、ConversationView 的 SSE 都保持原样 */}
      <div
        className={`wb-view${showSettings ? ' wb-off' : ''}`}
        inert={showSettings}
        aria-hidden={showSettings || undefined}
      >
        {selected ? (
          <ConversationView
            key={selected.id} id={selected.id} title={conversationName(selected, lang)} load={load} submit={submit} claimTurn={claimTurn}
            onMenu={openDrawer} previewOpen={previewOpen} setPreviewOpen={setPreviewOpen} onActive={onActive}
            onDeleteMemory={deleteMemory}
            onUnauthorized={onUnauthorized}
          />
        ) : (
          <main className="wb-main">
            <header className="wb-hdr">
              <button type="button" className="icon-btn only-m" aria-label={t('wb.openSessions')} onClick={openDrawer}><Menu size={18} aria-hidden /></button>
              <h1>{t('wb.newChat')}</h1>
            </header>
            <div className="wb-scroll">
              <div className="wb-thread">
                {isDraft ? <EmptyState onPick={(kind) => setPickerRequest({ kind, n: Date.now() })} /> : (
                  <div role="status" aria-label={t('wb.loadingDesk')} className="wb-center">
                    <span className="wb-dots"><i /><i /><i /></span>
                  </div>
                )}
              </div>
            </div>
            <div className="wb-dock">
              {error && <p className="wb-alert wb-send-err" role="alert">{error}</p>}
              <Composer disabled={!isDraft} running={false} stopping={false} onSend={(text, opts) => startTask(text, undefined, opts?.incognito, opts?.uploadIds)} onStop={() => undefined} pickerRequest={pickerRequest} incognito={incognito} />
            </div>
          </main>
        )}
      </div>
      {showSettings && (
        <SettingsPage
          email={email} theme={theme} onTheme={setTheme} onLogout={onLogout}
          onClose={() => setShowSettings(false)} onUnauthorized={onUnauthorized}
        />
      )}
      {pendingDelete && (
        <ConfirmDialog
          title={t('wb.deleteTitle', { name: conversationName(pendingDelete, lang) })}
          description={t('wb.deleteDesc')}
          confirmLabel={busy ? t('wb.deleting') : t('common.delete')}
          cancelLabel={t('common.cancel')}
          danger busy={busy} error={deleteError}
          onConfirm={() => void confirmDelete()}
          onCancel={() => { if (!busy) { setPendingDelete(undefined); setDeleteError(undefined); } }}
        />
      )}
      {pendingRename && (
        <RenameDialog
          key={pendingRename.id} conversation={pendingRename}
          onCancel={() => setPendingRename(undefined)}
          onSave={(title) => rename(pendingRename, title)}
        />
      )}
      {selected && error && (
        <p className="wb-alert wb-toast" role="alert" onClick={() => setError(undefined)}>{error}</p>
      )}
    </div>
  );
}
