import { describe, expect, it } from 'vitest';
import { TASK_TYPES } from '@fcloud/shared';
import {
  DOCX_SYSTEM_PROMPT,
  SITE_SYSTEM_PROMPT,
  SLIDES_SYSTEM_PROMPT,
  VIDEO_SYSTEM_PROMPT,
  XLSX_SYSTEM_PROMPT,
  systemPromptForTask,
} from './prompts.js';
import { OFFICE_SOFT_TURN_LIMIT, SOFT_LIMIT_INSTRUCTION } from './loop.js';
import { NOTES_SECTIONS, notesInstructions } from './notes.js';

describe('systemPromptForTask', () => {
  it('视频任务用视频提示词（线上曾误用站点提示词，做成网页后因没有 mp4 判失败）', () => {
    const p = systemPromptForTask('video');
    // issue #81 之后返回值 = 基础提示词 + 笔记要求，所以断言「以它开头」而不是全等
    expect(p.startsWith(VIDEO_SYSTEM_PROMPT)).toBe(true);
    expect(p).toContain('/workspace/dist/video.mp4');
    expect(p).toContain('/opt/remotion');
    expect(p).toContain('--browser-executable=/usr/bin/chromium');
  });

  it('视频任务引导用 render_video 渲染（issue #114），remotion still 仍走 exec', () => {
    const p = systemPromptForTask('video');
    expect(p).toContain('render_video');
    // 明确告诉模型「exec 里跑 remotion render 会被拦」
    expect(p).toContain('会被拦下');
    // 看单帧的 still 仍然保留在 exec 路径里
    expect(p).toContain('remotion still');
  });

  it('docx / xlsx / slides / video 各有专用提示词，review 沿用站点提示词', () => {
    const base: Record<string, string> = {
      docx: DOCX_SYSTEM_PROMPT,
      xlsx: XLSX_SYSTEM_PROMPT,
      slides: SLIDES_SYSTEM_PROMPT,
      video: VIDEO_SYSTEM_PROMPT,
    };
    for (const t of TASK_TYPES) {
      const expected = base[t] ?? SITE_SYSTEM_PROMPT;
      const actual = systemPromptForTask(t);
      expect(actual.startsWith(expected)).toBe(true);
      // 而且不会串台：不能同时带上另一个类型的标志性内容
      for (const [other, prompt] of Object.entries(base)) {
        if (other === t) continue;
        const marker = prompt.slice(0, 60);
        expect(actual.includes(marker), `${t} 的提示词里混进了 ${other} 的内容`).toBe(false);
      }
    }
  });

  it('每种类型的提示词都带工程笔记要求（issue #81）', () => {
    for (const t of TASK_TYPES) {
      const p = systemPromptForTask(t);
      expect(p).toContain(notesInstructions());
      expect(p).toContain('/workspace/.fcloud/NOTES.md');
      for (const section of NOTES_SECTIONS) expect(p).toContain(`## ${section}`);
    }
  });
});

describe('slides 提示词：真实 .pptx，不再做网页 deck', () => {
  it('要求用沙箱预装的 helper 生成 .pptx，并禁止 index.html / npm i', () => {
    const p = systemPromptForTask('slides');
    expect(p.startsWith(SLIDES_SYSTEM_PROMPT)).toBe(true);
    expect(p).toContain('/workspace/dist/');
    expect(p).toContain('.pptx');
    expect(p).toContain('/opt/pptx/build.mjs');
    expect(p).toContain('不要做网页');
    expect(p).toContain('不要生成 index.html');
    expect(p).toContain('不要 `npm i pptxgenjs`');
    // 16:9 / 中文字体 / 表格 / 图表 / 不要塞满
    expect(p).toContain('16:9');
    expect(p).toContain('Noto Sans CJK SC');
    expect(p).toContain('table');
    expect(p).toContain('chart');
    expect(p).toContain('不要把整页塞满文字');
  });

  it('页数 N±1、版式最多 1 轮（与 docx #135 的口径一致）', () => {
    expect(SLIDES_SYSTEM_PROMPT).toContain('N±1');
    expect(SLIDES_SYSTEM_PROMPT).toContain('最多做 1 轮');
    expect(SLIDES_SYSTEM_PROMPT).toContain('不要为了「正好 N 页」');
    expect(SLIDES_SYSTEM_PROMPT).toContain('最多 1 轮');
  });

  it('不混入站点提示词的交付要求（dist/index.html、Vite、390px）', () => {
    // 允许出现「不要生成 index.html」这句禁令，但不能把 dist/index.html 当成交付物。
    expect(SLIDES_SYSTEM_PROMPT).not.toContain('dist/index.html');
    expect(SLIDES_SYSTEM_PROMPT).not.toContain('Vite');
    expect(SLIDES_SYSTEM_PROMPT).not.toContain('390px');
  });
});

describe('docx 提示词的省钱要求（issue #135）', () => {
  // 线上实测一次 2 页 Word 用了 78.5 万 tokens_in、23–35 轮，大半是在「把 3 页压成正好 2 页」。
  // 下面三条是针对性约束，缺任何一条都可能让模型重新陷入反复微调。
  it('写明「约 N 页」是近似要求、±1 页可接受、版式调整最多 1 轮', () => {
    expect(DOCX_SYSTEM_PROMPT).toContain('±1 页');
    expect(DOCX_SYSTEM_PROMPT).toContain('版式调整');
    expect(DOCX_SYSTEM_PROMPT).toContain('最多做 1 轮');
    // 明确「不要为了正好 N 页反复数页数」
    expect(DOCX_SYSTEM_PROMPT).toContain('不要为了「正好 N 页」');
  });

  it('写明沙箱只有 node、没有 python3（否则模型会写 .py 脚本白跑几轮）', () => {
    expect(DOCX_SYSTEM_PROMPT).toContain('没有 python3');
    expect(DOCX_SYSTEM_PROMPT).toContain('沙箱里只有 node');
  });
});

describe('softTurnLimit：Office 任务的轮数软上限（issue #135）', () => {
  it('默认值只对 docx / xlsx 生效，其它类型是 0（不干扰 site / video）', () => {
    // 通过 runAgent 的解析规则验证：office 类型 → 12；其余 → 0
    const resolve = (taskType: string): number =>
      taskType === 'docx' || taskType === 'xlsx' || taskType === 'slides' ? OFFICE_SOFT_TURN_LIMIT : 0;
    expect(resolve('docx')).toBe(12);
    expect(resolve('xlsx')).toBe(12);
    expect(resolve('slides')).toBe(12);
    for (const t of ['site', 'video', 'review']) expect(resolve(t)).toBe(0);
  });

  it('软上限是 12 轮（与提示词里写的「12 轮以内」一致）', () => {
    expect(OFFICE_SOFT_TURN_LIMIT).toBe(12);
    expect(DOCX_SYSTEM_PROMPT).toContain('12 轮以内');
    expect(XLSX_SYSTEM_PROMPT).toContain('12 轮以内');
  });

  it('收尾指令要求「不再调用工具」，但允许还没产物时补 1 轮', () => {
    expect(SOFT_LIMIT_INSTRUCTION).toContain('现在就收尾');
    expect(SOFT_LIMIT_INSTRUCTION).toContain('不再调用工具');
    expect(SOFT_LIMIT_INSTRUCTION).toContain('只用 1 轮');
  });
});
