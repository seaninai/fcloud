// 3.20.1：选择题的问题不要在回复里出现两遍。
import { describe, expect, it } from 'vitest';
import { askAlreadyInReply } from './chat-turn-runner.js';

describe('askAlreadyInReply', () => {
  it('没说话 → 要追加问题', () => expect(askAlreadyInReply('', '选哪种？')).toBe(false));
  it('正文已经原样包含问题 → 不追加', () => expect(askAlreadyInReply('好的。选哪种？', '选哪种？')).toBe(true));
  it('正文换了说法但已经在提问 → 不追加', () => expect(askAlreadyInReply('材料形式差别挺大，你想先准备哪一种？', '你最想先拿到哪种材料？')).toBe(true));
  it('正文只是铺垫、没提问 → 追加', () => expect(askAlreadyInReply('跟投资人谈，材料形式差别挺大。', '选哪种？')).toBe(false));
});
