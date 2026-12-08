// 可复用确认弹窗：取消 / Esc / 点遮罩 / 确认 / busy 防重复，以及关闭后焦点回到触发按钮。
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialog } from './dialog.js';

function props(over: Partial<Parameters<typeof ConfirmDialog>[0]> = {}): Parameters<typeof ConfirmDialog>[0] {
  return {
    title: '删除会话「项目一」？',
    description: '删除后无法恢复，对话记录会一并删除。',
    confirmLabel: '删除',
    cancelLabel: '取消',
    danger: true,
    onConfirm: vi.fn(),
    onCancel: vi.fn(),
    ...over,
  };
}

afterEach(cleanup);

describe('ConfirmDialog', () => {
  it('有 aria-modal / alertdialog 标题描述；取消和确认各调一次', () => {
    const p = props();
    render(<ConfirmDialog {...p} />);
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-labelledby')).toBe('wb-confirm-title');
    expect(screen.getByRole('heading', { name: '删除会话「项目一」？' })).toBeTruthy();
    expect(screen.getByText('删除后无法恢复，对话记录会一并删除。')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(p.onCancel).toHaveBeenCalledTimes(1);
    expect(p.onConfirm).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    expect(p.onConfirm).toHaveBeenCalledTimes(1);
  });

  it('Esc 和点遮罩都关闭，不会误触确认', () => {
    const p = props();
    const { container } = render(<ConfirmDialog {...p} />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(p.onCancel).toHaveBeenCalledTimes(1);
    fireEvent.mouseDown(container.querySelector('.wb-modal-layer')!);
    expect(p.onCancel).toHaveBeenCalledTimes(2);
    expect(p.onConfirm).not.toHaveBeenCalled();
  });

  it('busy 时两个按钮禁用、点击不重复提交，Esc 也不关闭', () => {
    const p = props({ busy: true, confirmLabel: '删除中…' });
    render(<ConfirmDialog {...p} />);
    const confirm = screen.getByRole('button', { name: '删除中…' }) as HTMLButtonElement;
    const cancel = screen.getByRole('button', { name: '取消' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(cancel.disabled).toBe(true);
    fireEvent.click(confirm);
    fireEvent.click(cancel);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(p.onConfirm).not.toHaveBeenCalled();
    expect(p.onCancel).not.toHaveBeenCalled();
  });

  it('关闭后焦点回到打开它的按钮', () => {
    const trigger = document.createElement('button');
    trigger.textContent = '打开';
    document.body.append(trigger);
    trigger.focus();
    const p = props();
    const { unmount } = render(<ConfirmDialog {...p} />);
    unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});
