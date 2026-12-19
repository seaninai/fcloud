import { describe, expect, it } from 'vitest';
import { fullPrompt, KIND_META, TEMPLATES, templatesOf } from './templates.js';

/** 3.24.2：小游戏从「网页」里拆成独立分类（后端任务类型仍然是 site，只影响模板分栏）。 */
const GAME_IDS = ['game-sky-courier', 'game-neon-survivor', 'game-star-defense', 'game-mushroom-td'];

describe('小游戏分类（3.24.2）', () => {
  it('KIND_META 里有「小游戏」，中英文标签齐全且已就绪', () => {
    expect(KIND_META.game).toEqual({
      label: '小游戏', action: '做小游戏', hint: '能直接玩的网页游戏', ready: true,
      labelEn: 'Games', actionEn: 'Make a game', hintEn: 'A browser game you can play',
    });
  });

  it('game 分类下正好这 4 个模板，并且都在 TEMPLATES 里声明了 kind: game', () => {
    expect(templatesOf('game').map((template) => template.id)).toEqual(GAME_IDS);
    for (const template of TEMPLATES) {
      if (GAME_IDS.includes(template.id)) expect(template.kind).toBe('game');
    }
  });

  it('这 4 个游戏模板不再出现在「网页」分类里', () => {
    const siteIds = templatesOf('site').map((template) => template.id);
    for (const id of GAME_IDS) expect(siteIds).not.toContain(id);
    // 网页分类不能因此变空：原来的 20 个网页模板（8 个 VibeFather + 12 个风格模板）都还在
    expect(siteIds).toHaveLength(20);
  });

  it('游戏模板发出去的还是网页任务的提示词（dist/index.html + 通用网页游戏要求）', () => {
    for (const template of templatesOf('game')) {
      const prompt = fullPrompt(template, 'zh');
      expect(prompt, template.id).toContain('dist/');
      expect(prompt, template.id).toContain('dist/index.html');
      expect(prompt, template.id).toContain('通用要求（网页游戏）');
      // 不是 PPT / 视频的产物口径
      expect(prompt, template.id).not.toContain('.pptx');
      expect(prompt, template.id).not.toContain('dist/video.mp4');
    }
  });
});
