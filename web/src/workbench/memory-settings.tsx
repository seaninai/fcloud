// 设置页：外观 / 语言 / 记忆 / 账户。
//
// 记忆部分是 issue #82 第 6 条的原功能，整体搬进「设置」后逻辑不变：
//   - 两个开关：生成并使用记忆 / 搜索过去对话（后者依赖前者）
//   - 按主题分组列出条目，可逐条删除、一键清空（不可撤销，二次确认）
//   - 顶部一段说明讲清「记什么 / 不记什么」
//
// 外观与语言直接改 workbench / Provider 的同一份状态：即时生效、立即持久化，
// 不做第二份本地状态，避免侧栏快捷切换和设置页互相打架。
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Brain, ChevronDown, CircleAlert, LogOut, Moon, Sun, Trash2, X } from 'lucide-react';
import type { UserMemory } from '@fcloud/shared';
import { api, ApiRequestError, type MemoryResponse } from '../api.js';
import { useI18n, type MessageKey } from '../i18n.js';
import type { Theme } from '../components/ThemeToggle.js';

/** 说明文字（与 worker / api 的提示词口径一致；英文版用于 en 界面）。 */
export const MEMORY_EXPLAIN = {
  title: '记忆',
  what: 'fcloud 会记住你长期有用的信息：做什么工作、喜欢什么风格、常用的品牌或项目名，下次不用重复说。',
  notWhat: '不会记：一次性要求、临时情绪、闲聊；也永远不会记身份证号、手机号、银行卡、密码密钥、健康等敏感信息。',
} as const;

interface SettingsPageProps {
  email: string;
  theme: Theme;
  onTheme: (theme: Theme) => void;
  onLogout?: () => void;
  onClose: () => void;
  onUnauthorized: () => void;
}

/** 一段开关（带标题、说明、可选禁用）。 */
function Toggle({ label, hint, checked, disabled, onChange }: {
  label: string;
  hint: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}): React.JSX.Element {
  return (
    <label className={`mem-toggle ${disabled ? 'off' : ''}`}>
      <span className="tx">
        <b>{label}</b>
        <small>{hint}</small>
      </span>
      <input
        type="checkbox" role="switch" checked={checked} disabled={disabled}
        aria-label={label}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}

/** 记忆卡片：开关、分组列表、逐条删除、清空二次确认；401 回登录。 */
const MemorySection = memo(function MemorySection({ onUnauthorized }: { onUnauthorized: () => void }): React.JSX.Element {
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  const [data, setData] = useState<MemoryResponse | null>(null);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  /** 和 ConversationView / Workbench 一样：401 就回登录页，其余给一句能看懂的提示（预审第 2 条）。 */
  const fail = useCallback((cause: unknown, fallbackKey: MessageKey): string => {
    if (cause instanceof ApiRequestError && cause.status === 401) onUnauthorized();
    return cause instanceof ApiRequestError ? cause.message : tRef.current(fallbackKey);
  }, [onUnauthorized]);

  const load = useCallback(async () => {
    try {
      setData(await api.memory());
      setError(undefined);
    } catch (cause) {
      setError(fail(cause, 'mem.loadFailed'));
    }
  }, [fail]);

  useEffect(() => { void load(); }, [load]);

  const patchSettings = useCallback(async (patch: { memoryEnabled?: boolean; chatSearchEnabled?: boolean }) => {
    setBusy(true);
    try {
      const { settings } = await api.updateMemorySettings(patch);
      // 关掉记忆时，搜索也跟着不可用（后端仍会保留 chatSearchEnabled，但界面灰掉）
      setData((current) => current ? { ...current, settings } : current);
      setError(undefined);
    } catch (cause) {
      setError(fail(cause, 'mem.saveFailed'));
    } finally {
      setBusy(false);
    }
  }, [fail]);

  const deleteOne = useCallback(async (id: number) => {
    try {
      await api.deleteMemory(id);
      setData((current) => current ? { ...current, memories: current.memories.filter((m) => m.id !== id) } : current);
    } catch (cause) {
      setError(fail(cause, 'mem.deleteFailed'));
    }
  }, [fail]);

  const clearAll = useCallback(async () => {
    setBusy(true);
    try {
      await api.clearMemories();
      setData((current) => current ? { ...current, memories: [] } : current);
      setConfirmClear(false);
    } catch (cause) {
      setError(fail(cause, 'mem.clearFailed'));
    } finally {
      setBusy(false);
    }
  }, [fail]);

  /** 按主题分组（Claude 的「按主题保存」在设置页也就按主题显示）。 */
  const groups = useMemo(() => {
    const map = new Map<string, UserMemory[]>();
    for (const m of data?.memories ?? []) {
      const list = map.get(m.topic) ?? [];
      list.push(m);
      map.set(m.topic, list);
    }
    return [...map.entries()];
  }, [data?.memories]);

  const memoryEnabled = data?.settings.memoryEnabled ?? true;
  const chatSearchEnabled = data?.settings.chatSearchEnabled ?? true;

  return (
    <div className="mem-body">
      <div className="set-head">
        <h2 id="set-memory">{t('settings.memory')}</h2>
        {data && <span className="count">{data.memories.length} / {data.maxMemories}</span>}
      </div>
      <section className="mem-intro">
        <p>{t('mem.what')}</p>
        <p className="dim">{t('mem.notWhat')}</p>
      </section>

      {error && <p className="wb-alert" role="alert">{error}</p>}

      <section className="mem-switches" aria-label={t('mem.switchesAria')}>
        <Toggle
          label={t('mem.enabled')}
          hint={t('mem.enabledHint')}
          checked={memoryEnabled} disabled={busy}
          onChange={(next) => void patchSettings({ memoryEnabled: next })}
        />
        <Toggle
          label={t('mem.search')}
          hint={memoryEnabled ? t('mem.searchOn') : t('mem.searchOff')}
          checked={chatSearchEnabled && memoryEnabled} disabled={busy || !memoryEnabled}
          onChange={(next) => void patchSettings({ chatSearchEnabled: next })}
        />
      </section>

      <section className="mem-list" aria-label={t('mem.listAria')}>
        {groups.length === 0 ? (
          <div className="mem-empty">
            <Brain size={18} aria-hidden />
            <p>{data ? t('mem.empty') : t('mem.emptyLoading')}</p>
          </div>
        ) : (
          groups.map(([topic, items]) => {
            const open = expanded[topic] !== false;
            return (
              <div key={topic} className="mem-group">
                <button
                  type="button" className="mem-group-hd" aria-expanded={open}
                  onClick={() => setExpanded((current) => ({ ...current, [topic]: !open }))}
                >
                  <b>{topic}</b><span>{items.length}</span>
                  <ChevronDown className="chev" size={12} strokeWidth={2.2} aria-hidden />
                </button>
                {open && (
                  <ul>
                    {items.map((m) => (
                      <li key={m.id}>
                        <span className="tx">{m.content}</span>
                        <button
                          type="button" className="src-del" aria-label={t('mem.deleteAria', { content: m.content })}
                          title={t('mem.deleteTitle')} onClick={() => void deleteOne(m.id)}
                        >
                          <Trash2 size={12} aria-hidden />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })
        )}
      </section>

      {data && data.memories.length > 0 && (
        <section className="mem-danger">
          {confirmClear ? (
            <div className="confirm" role="alertdialog" aria-label={t('mem.confirmAria')}>
              <CircleAlert size={14} aria-hidden />
              <span>{t('mem.confirmText', { n: data.memories.length })}</span>
              <button type="button" className="danger" disabled={busy} onClick={() => void clearAll()}>{t('mem.confirm')}</button>
              <button type="button" onClick={() => setConfirmClear(false)}>{t('common.cancel')}</button>
            </div>
          ) : (
            <button type="button" className="danger-ghost" onClick={() => setConfirmClear(true)}>
              <Trash2 size={13} aria-hidden /> {t('mem.clear')}
            </button>
          )}
        </section>
      )}
    </div>
  );
});

const segmented = (active: boolean): string => `set-seg-btn${active ? ' on' : ''}`;

export const SettingsPage = memo(function SettingsPage({
  email, theme, onTheme, onLogout, onClose, onUnauthorized,
}: SettingsPageProps): React.JSX.Element {
  const { lang, setLang, t } = useI18n();
  return (
    <main className="wb-main wb-memory wb-settings" aria-label={t('settings.title')}>
      <header className="wb-hdr">
        <h1>{t('settings.title')}</h1>
        <span className="sp" />
        <button type="button" className="icon-btn" aria-label={t('settings.close')} title={t('settings.close')} onClick={onClose}>
          <X size={16} aria-hidden />
        </button>
      </header>
      <div className="wb-scroll">
        <div className="wb-settings-inner">
          <section className="set-card" aria-labelledby="set-appearance">
            <div className="set-head">
              <h2 id="set-appearance">{t('settings.appearance')}</h2>
              <p className="hint">{t('settings.appearanceHint')}</p>
            </div>
            <div className="set-seg" role="group" aria-label={t('settings.appearance')}>
              <button type="button" className={segmented(theme === 'light')} aria-pressed={theme === 'light'} onClick={() => onTheme('light')}>
                <Sun size={15} aria-hidden />{t('theme.light')}
              </button>
              <button type="button" className={segmented(theme === 'dark')} aria-pressed={theme === 'dark'} onClick={() => onTheme('dark')}>
                <Moon size={15} aria-hidden />{t('theme.dark')}
              </button>
            </div>
          </section>

          <section className="set-card" aria-labelledby="set-language">
            <div className="set-head">
              <h2 id="set-language">{t('settings.language')}</h2>
              <p className="hint">{t('settings.languageHint')}</p>
            </div>
            <div className="set-seg" role="group" aria-label={t('settings.language')}>
              <button type="button" className={segmented(lang === 'zh')} aria-pressed={lang === 'zh'} onClick={() => setLang('zh')}>中文</button>
              <button type="button" className={segmented(lang === 'en')} aria-pressed={lang === 'en'} onClick={() => setLang('en')}>English</button>
            </div>
          </section>

          <section className="set-card" aria-labelledby="set-memory">
            <MemorySection onUnauthorized={onUnauthorized} />
          </section>

          <section className="set-card" aria-labelledby="set-account">
            <div className="set-head">
              <h2 id="set-account">{t('settings.account')}</h2>
            </div>
            <div className="set-account">
              <div className="who">
                <small>{t('settings.accountEmail')}</small>
                <b>{email}</b>
              </div>
              {onLogout && (
                <button type="button" className="set-signout" onClick={onLogout}>
                  <LogOut size={15} aria-hidden />{t('settings.signOut')}
                </button>
              )}
            </div>
          </section>
        </div>
      </div>
    </main>
  );
});
