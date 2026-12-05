import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TemplatePicker } from './panels.js';

describe('模板演示链接', () => {
  it('在独立的新窗口链接打开演示，选用按钮仍选择模板', () => {
    const onChoose = vi.fn();
    render(<TemplatePicker kind="site" onKind={vi.fn()} onChoose={onChoose} onClose={vi.fn()} />);
    const link = screen.getByRole('link', { name: '看演示：街角咖啡馆（新窗口）' });
    expect(link.getAttribute('href')).toBe('/templates/cafe-warm/');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.closest('button')).toBeNull();
    link.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(link);
    expect(onChoose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '使用模板：街角咖啡馆' }));
    expect(onChoose).toHaveBeenCalledWith(expect.objectContaining({ id: 'cafe-warm' }));
  });
});
