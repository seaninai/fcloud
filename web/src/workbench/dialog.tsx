// 可复用的模态框 / 确认框（删除会话、重命名会话用）。
//
// 行为约定（和设计要求一致）：
//   - role=dialog / alertdialog + aria-modal，标题用 aria-labelledby
//   - Esc / 点遮罩关闭；关闭后焦点回到打开它的按钮
//   - Tab 焦点锁在弹窗内；背景滚动锁住
//   - 删除类操作用危险按钮，麻烦动作进行中禁用（防重复提交）
import { useEffect, useRef, type ReactNode } from 'react';
import { CircleAlert } from 'lucide-react';

const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled])', 'select:not([disabled])',
  'textarea:not([disabled])', '[tabindex]:not([tabindex="-1"])',
].join(',');

export interface ModalProps {
  role?: 'dialog' | 'alertdialog';
  /** 标题元素 id（aria-labelledby）。 */
  titleId: string;
  descriptionId?: string;
  onClose: () => void;
  className?: string;
  children: ReactNode;
}

/** 基础模态层：遮罩 + 焦点陷阱 + Esc/遮罩关闭 + 焦点恢复。 */
export function Modal({ role = 'dialog', titleId, descriptionId, onClose, className, children }: ModalProps): React.JSX.Element {
  const panel = useRef<HTMLDivElement | null>(null);
  // 用 ref 保存最新回调，避免父组件每次渲染都重建监听
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const bodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const focusables = (): HTMLElement[] => {
      const root = panel.current;
      if (!root) return [];
      return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
    };
    // 打开时把焦点放进弹窗（优先第一个可交互元素）
    const first = focusables()[0] ?? panel.current;
    first?.focus();

    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusables();
      const root = panel.current;
      if (!items.length || !root) {
        event.preventDefault();
        root?.focus();
        return;
      }
      const head = items[0]!;
      const tail = items.at(-1)!;
      const current = document.activeElement;
      if (event.shiftKey) {
        if (current === head || !root.contains(current)) {
          event.preventDefault();
          tail.focus();
        }
      } else if (current === tail || !root.contains(current)) {
        event.preventDefault();
        head.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = bodyOverflow;
      // 关闭后焦点回到触发按钮（除非它已经被移除）
      if (previous && previous.isConnected) previous.focus();
    };
  }, []);

  return (
    <div
      className="wb-modal-layer"
      onMouseDown={(event) => { if (event.target === event.currentTarget) close.current(); }}
    >
      <div
        ref={panel}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
        className={`wb-dialog${className ? ` ${className}` : ''}`}
      >
        {children}
      </div>
    </div>
  );
}

export interface ConfirmDialogProps {
  title: string;
  description?: string;
  confirmLabel: string;
  cancelLabel: string;
  /** 危险操作（删除）：确认按钮用红色。 */
  danger?: boolean;
  busy?: boolean;
  error?: string;
  onConfirm: () => void;
  onCancel: () => void;
  titleId?: string;
}

/** 二次确认框：取消 / 危险确认；busy 时两个按钮都禁用，避免重复点击。 */
export function ConfirmDialog({
  title, description, confirmLabel, cancelLabel, danger = false, busy = false, error, onConfirm, onCancel, titleId = 'wb-confirm-title',
}: ConfirmDialogProps): React.JSX.Element {
  const descriptionId = description ? `${titleId}-desc` : undefined;
  const cancel = (): void => { if (!busy) onCancel(); };
  return (
    <Modal role="alertdialog" titleId={titleId} descriptionId={descriptionId} onClose={cancel}>
      <h2 id={titleId}>{title}</h2>
      {description && <p className="wb-dialog-desc" id={descriptionId}>{description}</p>}
      {error && <p className="wb-dialog-error" role="alert">{error}</p>}
      <div className="wb-dialog-actions">
        <button type="button" className="wb-dialog-btn ghost" disabled={busy} onClick={cancel}>{cancelLabel}</button>
        <button
          type="button" className={`wb-dialog-btn ${danger ? 'danger' : 'primary'}`}
          disabled={busy} onClick={onConfirm}
        >
          {busy && <CircleAlert size={13} aria-hidden />}{confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
