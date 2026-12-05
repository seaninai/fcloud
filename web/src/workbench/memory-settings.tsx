// 设置 → 记忆（issue #82 第 6 条）。
//
// 对齐 ChatGPT / Claude 的设置页：
//   - 两个开关：生成并使用记忆 / 搜索过去对话（后者依赖前者，关掉前者时后者一起灰掉）
//   - 按主题分组列出条目，可逐条删除、一键清空（不可撤销，二次确认）
//   - 顶部一段说明讲清「记什么 / 不记什么」
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { Brain, ChevronDown, CircleAlert, Trash2 } from 'lucide-react';
import type { UserMemory } from '@fcloud/shared';
import { api, ApiRequestError, type MemoryResponse } from '../api.js';

/** 说明文字（与 worker / api 的提示词口径一致）。 */
export const MEMORY_EXPLAIN = {
  title: '记忆',
  what: 'fcloud 会记住你长期有用的信息：做什么工作、喜欢什么风格、常用的品牌或项目名，下次不用重复说。',
  notWhat: '不会记：一次性要求、临时情绪、闲聊；也永远不会记身份证号、手机号、银行卡、密码密钥、健康等敏感信息。',
} as const;

interface MemorySettingsPageProps {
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

export const MemorySettingsPage = memo(function MemorySettingsPage({ onUnauthorized }: MemorySettingsPageProps): React.JSX.Element {
  const [data, setData] = useState<MemoryResponse | null>(null);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  /** 和 ConversationView / Workbench 一样：401 就回登录页，其余给一句能看懂的提示（预审第 2 条）。 */
  const fail = useCallback((cause: unknown, fallback: string): string => {
    if (cause instanceof ApiRequestError && cause.status === 401) onUnauthorized();
    return cause instanceof ApiRequestError ? cause.message : fallback;
  }, [onUnauthorized]);

  const load = useCallback(async () => {
    try {
      setData(await api.memory());
      setError(undefined);
    } catch (cause) {
      setError(fail(cause, '无法加载记忆，请稍后重试。'));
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
      setError(fail(cause, '没能保存设置，请稍后重试。'));
    } finally {
      setBusy(false);
    }
  }, [fail]);

  const deleteOne = useCallback(async (id: number) => {
    try {
      await api.deleteMemory(id);
      setData((current) => current ? { ...current, memories: current.memories.filter((m) => m.id !== id) } : current);
    } catch (cause) {
      setError(fail(cause, '没能删除这条记忆，请稍后重试。'));
    }
  }, [fail]);

  const clearAll = useCallback(async () => {
    setBusy(true);
    try {
      await api.clearMemories();
      setData((current) => current ? { ...current, memories: [] } : current);
      setConfirmClear(false);
    } catch (cause) {
      setError(fail(cause, '没能清空记忆，请稍后重试。'));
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
    <main className="wb-main wb-memory" aria-label="记忆设置">
      <header className="wb-hdr">
        <h1>{MEMORY_EXPLAIN.title}</h1>
        {data && <span className="count">{data.memories.length} / {data.maxMemories}</span>}
      </header>
      <div className="wb-scroll">
        <section className="mem-intro">
          <p>{MEMORY_EXPLAIN.what}</p>
          <p className="dim">{MEMORY_EXPLAIN.notWhat}</p>
        </section>

        {error && <p className="wb-alert" role="alert">{error}</p>}

        <section className="mem-switches" aria-label="记忆开关">
          <Toggle
            label="生成并使用记忆"
            hint="关闭后，新对话不再记住你、也不再注入已有记忆（已有条目不会删掉）"
            checked={memoryEnabled} disabled={busy}
            onChange={(next) => void patchSettings({ memoryEnabled: next })}
          />
          <Toggle
            label="搜索过去对话"
            hint={memoryEnabled ? '在需要时用关键词检索你以前的对话（不含无痕对话）' : '记忆关闭时不可用'}
            checked={chatSearchEnabled && memoryEnabled} disabled={busy || !memoryEnabled}
            onChange={(next) => void patchSettings({ chatSearchEnabled: next })}
          />
        </section>

        <section className="mem-list" aria-label="记忆条目">
          {groups.length === 0 ? (
            <div className="mem-empty">
              <Brain size={18} aria-hidden />
              <p>{data ? '还没有记忆。在对话里说「记住我喜欢深色简洁风格」，或让助手自己发现长期偏好。' : '正在加载…'}</p>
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
                            type="button" className="src-del" aria-label={`删除记忆「${m.content}」`}
                            title="删除这条记忆" onClick={() => void deleteOne(m.id)}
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
              <div className="confirm" role="alertdialog" aria-label="确认清空记忆">
                <CircleAlert size={14} aria-hidden />
                <span>清空后无法恢复（{data.memories.length} 条）</span>
                <button type="button" className="danger" disabled={busy} onClick={() => void clearAll()}>确认清空</button>
                <button type="button" onClick={() => setConfirmClear(false)}>取消</button>
              </div>
            ) : (
              <button type="button" className="danger-ghost" onClick={() => setConfirmClear(true)}>
                <Trash2 size={13} aria-hidden /> 清空全部记忆
              </button>
            )}
          </section>
        )}
      </div>
    </main>
  );
});
