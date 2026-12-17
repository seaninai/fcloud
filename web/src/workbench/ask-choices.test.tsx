// 3.20 选择题按钮。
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
  document.querySelector('.wb-composer')?.remove();
  vi.unstubAllGlobals();
});

describe('AskChoices', () => {
  it('每个选项一个按钮，最后固定「自己输入」；点选项把文字发出去', async () => {
    const picked: string[] = [];
    await act(async () => root.render(<AskChoices options={['网页', 'PPT']} onPick={(t) => picked.push(t)} />));
    const buttons = [...host.querySelectorAll('button')];
    expect(buttons.map((b) => b.textContent)).toEqual(['网页', 'PPT', '自己输入…']);
    await act(async () => buttons[1]!.click());
    expect(picked).toEqual(['PPT']);
  });

  it('「自己输入」把光标放进输入框，不发送', async () => {
    const composer = document.createElement('div');
    composer.className = 'wb-composer';
    const box = document.createElement('textarea');
    composer.append(box);
    document.body.append(composer);
    const picked: string[] = [];
    await act(async () => root.render(<AskChoices options={['a', 'b']} onPick={(t) => picked.push(t)} />));
    await act(async () => host.querySelector<HTMLButtonElement>('.wb-ask-own')!.click());
    expect(document.activeElement).toBe(box);
    expect(picked).toEqual([]);
  });
});
