// 3.22 选择题卡片：问题 + 竖排选项（标题 + 说明）+ 底部直接输入。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AskChoices } from './panels.js';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const options = [
  { label: '按教材例子补全，用 Python', description: '我按常见例题补上函数和矩阵，用 Python 实现' },
  { label: '我把原题发给你', description: '等你补充原题公式再做' },
];

describe('AskChoices（3.22 卡片）', () => {
  it('显示问题、每个选项的标题和说明；点选项把标题发出去', async () => {
    const picked: string[] = [];
    await act(async () => root.render(<AskChoices question="公式丢了，怎么处理？" options={options} onPick={(t) => picked.push(t)} />));
    expect(host.querySelector('.wb-askcard-q')?.textContent).toBe('公式丢了，怎么处理？');
    expect(host.querySelector('[role=group]')?.getAttribute('aria-labelledby')).toBe(host.querySelector('.wb-askcard-q')?.id);
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('.wb-askcard-opt')];
    expect(buttons.map((b) => b.querySelector('.wb-askcard-label')?.textContent)).toEqual(options.map((o) => o.label));
    expect(buttons[0]!.querySelector('.wb-askcard-desc')?.textContent).toBe(options[0]!.description);
    await act(async () => buttons[1]!.click());
    expect(picked).toEqual(['我把原题发给你']);
  });

  it('3.20 的旧选项没有说明：只显示标题', async () => {
    await act(async () => root.render(<AskChoices question="q" options={[{ label: '网页' }, { label: 'PPT' }]} onPick={() => {}} />));
    expect(host.querySelectorAll('.wb-askcard-desc')).toHaveLength(0);
  });

  it('底部输入框：回车发送自己的回答并清空；空白不发', async () => {
    const picked: string[] = [];
    await act(async () => root.render(<AskChoices question="q" options={options} onPick={(t) => picked.push(t)} />));
    const input = host.querySelector<HTMLInputElement>('.wb-askcard-own')!;
    const type = async (value: string): Promise<void> => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      await act(async () => { setter.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); });
    };
    const enter = async (): Promise<void> => {
      await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    };
    await type('   ');
    await enter();
    expect(picked).toEqual([]);
    await type('  用 C++ 写  ');
    await enter();
    expect(picked).toEqual(['用 C++ 写']);
    expect(input.value).toBe('');
  });
});
