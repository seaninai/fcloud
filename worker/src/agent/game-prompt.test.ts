// 网页游戏提示词（2026-12，调研报告模块 2 落地）。
//
// 三件事必须锁住，缺一条这个改动就白做：
//   1. 游戏段真的包含沙箱预装运行时路径 `/opt/fcloud-game/`（否则模型还是会去 npm install / 用 CDN）；
//   2. 游戏段真的写了视觉与手感底线（裸方块禁令、标题页活背景、闪白、飘字、粒子、震屏、zzfx）；
//   3. 普通网页 / 文档 / PPT / 视频的提示词**一个字都不变**（游戏段只走 site + isGameTask 命中）。
import { describe, expect, it } from 'vitest';
import { TASK_TYPES } from '@fcloud/shared';
import {
  GAME_PROMPT_SECTION,
  SITE_SYSTEM_PROMPT,
  isGameTask,
  systemPromptForTask,
  systemPromptWithUserProfile,
} from './prompts.js';
import { notesInstructions } from './notes.js';

describe('游戏提示词：沙箱预装运行时的路径', () => {
  it('明确指向 /opt/fcloud-game/ 下的 phaser.min.js、zzfx.min.js 与速查卡', () => {
    expect(GAME_PROMPT_SECTION).toContain('/opt/fcloud-game/');
    expect(GAME_PROMPT_SECTION).toContain('/opt/fcloud-game/PHASER_CHEATSHEET.md');
    // 两个运行库都以 /opt/fcloud-game/ 下的 *.min.js 入口给出
    expect(GAME_PROMPT_SECTION).toContain('*.min.js');
    expect(GAME_PROMPT_SECTION).toContain('phaser.min.js');
    expect(GAME_PROMPT_SECTION).toContain('dist/js/');
  });

  it('要求把运行库拷进 dist 并用相对路径引用，禁止 CDN / npm / import（离线可玩）', () => {
    expect(GAME_PROMPT_SECTION).toContain('./js/phaser.min.js');
    expect(GAME_PROMPT_SECTION).toContain('禁 CDN');
    expect(GAME_PROMPT_SECTION).toContain('`npm i phaser`');
    expect(GAME_PROMPT_SECTION).toContain('import');
    expect(GAME_PROMPT_SECTION).toContain('离线可玩');
  });

  it('指明 Phaser 3.x（LLM 训练数据是 v3，按 4.x 写会静默失效）', () => {
    expect(GAME_PROMPT_SECTION).toContain('Phaser 3.x');
    expect(GAME_PROMPT_SECTION).toContain('ZzFX');
  });

  it('速查卡要告诉模型用 exec cat 读（read_file 有 /workspace 路径闸，读 /opt 会报路径越界）', () => {
    // 线上会真的踩到：模型拿 read_file 读 /opt/fcloud-game/PHASER_CHEATSHEET.md 会直接失败、白费一轮
    expect(GAME_PROMPT_SECTION).toContain('exec');
    expect(GAME_PROMPT_SECTION).toContain('`read_file` 读不了 /opt');
  });
});

describe('游戏提示词：视觉与手感底线', () => {
  it('禁止用单色 fillRect / add.rectangle 裸方块当主角敌人', () => {
    expect(GAME_PROMPT_SECTION).toContain('fillRect');
    expect(GAME_PROMPT_SECTION).toContain('add.rectangle');
    expect(GAME_PROMPT_SECTION).toContain('裸方块');
    // 解法要一起给：离屏纹理生成（轮廓 / 渐变 / 高光 / 描边）
    expect(GAME_PROMPT_SECTION).toContain('generateTexture');
    expect(GAME_PROMPT_SECTION).toContain('渐变');
    expect(GAME_PROMPT_SECTION).toContain('描边');
  });

  it('标题页必须用动态游戏世界当背景，禁止黑幕弹窗糊脸', () => {
    expect(GAME_PROMPT_SECTION).toContain('标题页');
    expect(GAME_PROMPT_SECTION).toContain('活的游戏世界');
    expect(GAME_PROMPT_SECTION).toContain('禁黑幕');
  });

  it('受击闪白 / 飘字 / 粒子爆发 / 震屏 / zzfx 音效都必须写出来', () => {
    expect(GAME_PROMPT_SECTION).toContain('闪白');
    expect(GAME_PROMPT_SECTION).toContain('setTintFill');
    expect(GAME_PROMPT_SECTION).toContain('飘字');
    expect(GAME_PROMPT_SECTION).toContain('粒子');
    expect(GAME_PROMPT_SECTION).toContain('add.particles');
    expect(GAME_PROMPT_SECTION).toContain('震屏');
    expect(GAME_PROMPT_SECTION).toContain('cameras.main.shake');
    expect(GAME_PROMPT_SECTION).toContain('zzfx');
    expect(GAME_PROMPT_SECTION).toContain('zzfxX.resume()');
  });

  it('帧率无关：位移用 delta', () => {
    expect(GAME_PROMPT_SECTION).toContain('delta');
  });
});

describe('游戏段长度：≤500 字（不膨胀上下文）', () => {
  it('整段字符数在 500 以内', () => {
    // 打印真实长度，方便对齐（将来改措辞时看这条日志就知道还剩多少余量）
    console.log(`GAME_PROMPT_SECTION length = ${GAME_PROMPT_SECTION.length}`);
    expect(GAME_PROMPT_SECTION.length).toBeLessThanOrEqual(500);
    expect(GAME_PROMPT_SECTION.length).toBeGreaterThan(200); // 又不能缩水到没内容
  });
});

describe('isGameTask：只认真正的游戏需求', () => {
  it('4 个游戏模板的需求都判定为游戏', () => {
    // 取自 web/src/workbench/templates.ts 的 prompt 开头（模板走 site 类型）
    const prompts = [
      '帮我做一个 3D 飞行网页游戏《云海信使》。玩法：玩家驾驶一架纸飞机…',
      '帮我做一个俯视角割草生存网页游戏《霓虹幸存者》。',
      '帮我做一个竖版太空射击网页游戏《星环防线》。',
      '帮我做一个塔防网页游戏《蘑菇森林保卫战》。',
    ];
    for (const p of prompts) expect(isGameTask(p), p.slice(0, 20)).toBe(true);
  });

  it('用户只说品类名（不带「游戏」二字）也算游戏', () => {
    expect(isGameTask('做一个 2048')).toBe(true);
    expect(isGameTask('帮我写个贪吃蛇')).toBe(true);
    expect(isGameTask('make me a tetris clone')).toBe(true);
    expect(isGameTask('build a tower defense game')).toBe(true);
  });

  it('普通网页需求不算游戏（否则普通网页会被强加游戏约束）', () => {
    const plain = [
      '做一个咖啡馆介绍页，深色主题，含菜单和地图',
      '写一个产品落地页，带定价表和 FAQ',
      '做一个个人作品集网站',
      'build a saas landing page with pricing',
      '做一个公司周报页面',
    ];
    for (const p of plain) expect(isGameTask(p), p).toBe(false);
  });

  it('「游戏公司官网 / 游戏行业报告」这类普通网页不算游戏', () => {
    expect(isGameTask('做一个游戏公司官网，介绍我们发行的作品')).toBe(false);
    expect(isGameTask('做一份游戏行业分析报告页面')).toBe(false);
    expect(isGameTask('build a game studio website')).toBe(false);
  });
});

describe('游戏段只追加在游戏 site 任务上，其它提示词一字不变', () => {
  it('site + game=true 才有游戏段', () => {
    const p = systemPromptForTask('site', { game: true });
    expect(p).toContain(GAME_PROMPT_SECTION);
    expect(p).toContain('/opt/fcloud-game/');
    // 站点提示词本体仍然在（游戏段是追加，不是替换）
    expect(p.startsWith(SITE_SYSTEM_PROMPT)).toBe(true);
  });

  it('默认不追加（普通网页任务与改动前完全一致）', () => {
    const plain = systemPromptForTask('site');
    expect(plain).not.toContain(GAME_PROMPT_SECTION);
    expect(plain).not.toContain('/opt/fcloud-game/');
    // 与「site + 语言规则 + 数据分析 + 笔记」的原始拼法逐字一致
    expect(plain).toBe(`${SITE_SYSTEM_PROMPT}\n\n${systemPromptForTask('site', { game: false }).slice(SITE_SYSTEM_PROMPT.length + 2)}`);
  });

  it('docx / xlsx / slides / video 即便传 game=true 也不会混进游戏段（防误用）', () => {
    for (const t of ['docx', 'xlsx', 'slides', 'video', 'review'] as const) {
      const p = systemPromptForTask(t, { game: true });
      expect(p, t).not.toContain(GAME_PROMPT_SECTION);
      expect(p, t).not.toContain('/opt/fcloud-game/');
    }
  });

  it('每种任务类型的提示词仍以各自的基础段开头、仍带笔记要求（没被游戏段插坏）', () => {
    for (const t of TASK_TYPES) {
      const p = systemPromptForTask(t);
      expect(p, t).toContain(notesInstructions());
      expect(p.endsWith(notesInstructions()), t).toBe(true);
    }
  });

  it('用户画像 + 游戏开关可以叠加（画像仍在最末尾）', () => {
    const base = systemPromptForTask('site', { game: true });
    const withProfile = systemPromptWithUserProfile('site', '# 关于这个用户\n- [工作] 做独立游戏', { game: true });
    expect(withProfile.startsWith(base)).toBe(true);
    expect(withProfile.endsWith('# 关于这个用户\n- [工作] 做独立游戏')).toBe(true);
  });

  it('非游戏任务传画像时不带游戏段', () => {
    const withProfile = systemPromptWithUserProfile('site', '# 关于这个用户', { game: false });
    expect(withProfile).not.toContain('/opt/fcloud-game/');
  });
});
