// 3.22：问题由卡片显示；存库的正文里只要没有原句就追加（旧消息和模型历史要看得到问了什么）。
import { describe, expect, it } from 'vitest';
import { askAlreadyInReply } from './chat-turn-runner.js';

describe('askAlreadyInReply', () => {
  it('没说话 → 要追加问题', () => expect(askAlreadyInReply('', '选哪种？')).toBe(false));
  it('正文已经原样包含问题 → 不追加', () => expect(askAlreadyInReply('好的。选哪种？', '选哪种？')).toBe(true));
  it('正文换了说法 → 仍追加原句（卡片里会去掉它，不会显示两遍）', () => expect(askAlreadyInReply('你想先准备哪一种？', '你最想先拿到哪种材料？')).toBe(false));
  it('正文只是铺垫 → 追加', () => expect(askAlreadyInReply('跟投资人谈，材料形式差别挺大。', '选哪种？')).toBe(false));
});
