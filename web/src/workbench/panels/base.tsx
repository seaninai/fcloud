// 共享展示基础（#36 拆自 panels.tsx）：类型名/状态名、图标、Logo、时间格式。
import { useEffect, useState } from 'react';
import type { Conversation, TaskStatus, TaskType } from '@fcloud/shared';
import { Clapperboard, Code, Gamepad2, Globe, Presentation, FileText, Sheet } from 'lucide-react';
import { translate, type Lang, type MessageKey } from '../../i18n.js';
import { KIND_META, type TemplateKind } from '../templates.js';

// issue #44 引入 docx / xlsx 后 TaskType 有 6 个取值；这里只补名字让 Record<TaskType> 的
// 穷举成立（否则全仓 typecheck 失败）。**不是**恢复 #50 删掉的产物类型选择器。
export const taskTypeNames: Record<TaskType, string> = {
  site: '网站', slides: '幻灯片', video: '视频', review: '代码审查', docx: 'Word 文档', xlsx: 'Excel 表格',
};

const TASK_TYPE_KEYS: Record<TaskType, MessageKey> = {
  site: 'type.site', slides: 'type.slides', video: 'type.video', review: 'type.review', docx: 'type.docx', xlsx: 'type.xlsx',
};

export const taskTypeName = (type: TaskType, lang: Lang): string => translate(lang, TASK_TYPE_KEYS[type]);

const STATUS_KEYS: Record<TaskStatus, MessageKey> = {
  queued: 'status.queued', running: 'status.running', verifying: 'status.verifying',
  done: 'status.done', failed: 'status.failed', canceled: 'status.canceled',
};

export const statusName = (status: TaskStatus, lang: Lang): string => translate(lang, STATUS_KEYS[status]);

export const conversationName = (conversation: Conversation, lang: Lang = 'zh'): string =>
  conversation.title.trim() || translate(lang, 'wb.defaultConversation');

export const kindText = (kind: TemplateKind, lang: Lang): { label: string; action: string; hint: string } => {
  const meta = KIND_META[kind];
  return lang === 'en'
    ? { label: meta.labelEn, action: meta.actionEn, hint: meta.hintEn }
    : { label: meta.label, action: meta.action, hint: meta.hint };
};

export function TypeIcon({ type, size = 15 }: { type: TaskType; size?: number }): React.JSX.Element {
  const Icon = type === 'site' ? Globe : type === 'slides' ? Presentation : type === 'video' ? Clapperboard : Code;
  return <Icon size={size} strokeWidth={1.7} aria-hidden />;
}

export function LogoMark({ size = 20 }: { size?: number }): React.JSX.Element {
  // 与 FinalCheck 官网 /favicon.svg 完全一致：圆角深底（竖向渐变 + 左上柔光 + 内描边）
  // + 鎏金渐变标志。注意 C 是「开口朝右」的弧、对勾落在开口里，不是封闭圆环。
  return (
    <svg width={size} height={size} viewBox="0 0 512 512" aria-hidden="true">
      <defs>
        <linearGradient id="wb-lb" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#2a2a30" /><stop offset="1" stopColor="#151518" /></linearGradient>
        <linearGradient id="wb-la" gradientUnits="userSpaceOnUse" x1="130" y1="130" x2="440" y2="390">
          <stop offset="0" stopColor="#f0d29c" /><stop offset=".55" stopColor="#d9a95c" /><stop offset="1" stopColor="#b8843e" />
        </linearGradient>
        <radialGradient id="wb-lgl" cx="0.3" cy="0.15" r="0.9">
          <stop offset="0" stopColor="#ffffff" stopOpacity="0.10" /><stop offset="0.6" stopColor="#ffffff" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect x="16" y="16" width="480" height="480" rx="112" fill="url(#wb-lb)" />
      <rect x="16" y="16" width="480" height="480" rx="112" fill="url(#wb-lgl)" />
      <rect x="17.5" y="17.5" width="477" height="477" rx="110.5" fill="none" stroke="#ffffff" strokeOpacity="0.09" strokeWidth="3" />
      <g fill="none" stroke="url(#wb-la)" strokeWidth="30" strokeLinecap="round" strokeLinejoin="round" transform="translate(-14 0)">
        {/* F */}
        <path d="M140 362 V196 q0 -44 44 -44 H226" />
        <path d="M140 258 H208" />
        {/* C：开口朝右，开口里放对勾 */}
        <path d="M392 200 A88 88 0 1 0 374 338" />
        <path d="M356 272 L384 300 L436 240" />
      </g>
    </svg>
  );
}

// ---------- 时间 ----------
export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m ${Math.floor((ms % 60_000) / 1000)}s`;
}

export function relTime(iso: string, now = Date.now(), lang: Lang = 'zh'): string {
  const min = (now - Date.parse(iso)) / 60_000;
  if (!Number.isFinite(min)) return '';
  if (min < 1) return translate(lang, 'time.justNow');
  if (min < 60) return `${Math.floor(min)}m`;
  if (min < 1440) return `${Math.floor(min / 60)}h`;
  return `${Math.floor(min / 1440)}d`;
}

/** 只重绘自己的计时器，不让整条对话每秒重渲染。 */
export function Elapsed({ since }: { since: number }): React.JSX.Element {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  return <span className="el">{s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`}</span>;
}

export function KindIcon({ kind, size = 15 }: { kind: TemplateKind; size?: number }): React.JSX.Element {
  const Icon = kind === 'site' ? Globe : kind === 'game' ? Gamepad2 : kind === 'slides' ? Presentation : kind === 'video' ? Clapperboard : kind === 'docx' ? FileText : Sheet;
  return <Icon size={size} strokeWidth={1.7} aria-hidden />;
}
