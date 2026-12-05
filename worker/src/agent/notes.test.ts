// 单测：工程笔记与交接摘要（issue #81）。
//
// 这里覆盖的是「上下文怎么拼」这一层纯逻辑；沙箱读写与两轮任务的行为在
// worker/src/agent/loop.test.ts（有 NOTES 时注入）与
// worker/src/queue/e2e-notes.int.test.ts（真沙箱两轮）里。
import { describe, expect, it } from 'vitest';
import {
  HANDOFF_MAX_CHARS,
  NOTES_ABS_PATH,
  NOTES_MAX_CHARS,
  NOTES_SECTIONS,
  alreadyHasFixIssues,
  clampHandoff,
  clampNotes,
  extractHandoff,
  hasNotesContent,
  mergeFixIssues,
  notesInstructions,
  renderHandoffContext,
  renderNotesContext,
} from './notes.js';

const FULL_NOTES = [
  '## 做了什么',
  '做了番茄钟首页，暗色底 + 金色强调，单页无构建。',
  '',
  '## 关键设计决定及原因',
  '用 localStorage 存会话状态，因为功能都是纯前端的，加后端只会让部署变复杂。',
  '',
  '## 试过但放弃的方案',
  '试过用 Canvas 画进度环，390px 下抗锯齿发虚，改成 SVG 描边。',
  '',
  '## 已知问题与下一步',
  '休息结束时没有声音提示；下一步想加 Web Audio 的短提示音。',
].join('\n');

describe('工程笔记的要求文本', () => {
  it('四节标题固定，且写明覆盖更新与字数上限', () => {
    const text = notesInstructions();
    for (const section of NOTES_SECTIONS) expect(text).toContain(`## ${section}`);
    expect(text).toContain('覆盖更新');
    expect(text).toContain(`${NOTES_MAX_CHARS} 字`);
    // 路径必须是 .fcloud 下、不是 dist
    expect(text).toContain(NOTES_ABS_PATH);
    expect(NOTES_ABS_PATH).toBe('/workspace/.fcloud/NOTES.md');
    expect(NOTES_ABS_PATH).not.toContain('dist');
  });

  it('明确禁止把密钥写进笔记', () => {
    expect(notesInstructions()).toMatch(/不要.*密钥|密钥.*不要/s);
  });
});

describe('注入上一轮笔记', () => {
  it('有笔记时注入，并标明是上一轮的工程笔记、要求先读再动手', () => {
    const ctx = renderNotesContext(FULL_NOTES);
    expect(ctx).toContain('【上一轮的工程笔记】');
    expect(ctx).toContain('先读完它再动手');
    // 原文完整带进来（剪切掉首尾空白后）
    expect(ctx).toContain('用 localStorage 存会话状态');
    expect(ctx).toContain('试过用 Canvas 画进度环');
  });

  it('笔记为空 / 只有空白时不注入（不能凭空造一段空标题）', () => {
    expect(renderNotesContext('')).toBe('');
    expect(renderNotesContext('   \n\n  ')).toBe('');
  });

  it('只有标题没有正文的笔记视为没有内容', () => {
    expect(hasNotesContent(null)).toBe(false);
    expect(hasNotesContent('## 做了什么\n## 已知问题与下一步')).toBe(false);
    expect(hasNotesContent(FULL_NOTES)).toBe(true);
  });

  it('超长笔记按节截断，四节标题都还在，并注明省略字数', () => {
    const huge = NOTES_SECTIONS.map(
      (name) => `## ${name}\n${'这是一段很长的说明。'.repeat(200)}`,
    ).join('\n\n');
    expect(huge.length).toBeGreaterThan(NOTES_MAX_CHARS);
    const clamped = clampNotes(huge);
    for (const section of NOTES_SECTIONS) expect(clamped).toContain(`## ${section}`);
    expect(clamped).toContain('已省略');
    // 允许省略说明本身占几十字
    expect(clamped.length).toBeLessThanOrEqual(NOTES_MAX_CHARS + 60);
  });

  it('不超长的笔记原样返回（不做无意义改写）', () => {
    expect(clampNotes(FULL_NOTES)).toBe(FULL_NOTES);
  });
});

describe('上一轮交接摘要', () => {
  it('有 handoff 时注入，并提示它只是摘要、以磁盘文件为准', () => {
    const ctx = renderHandoffContext('## 1. 主要请求与意图\n做一个番茄钟');
    expect(ctx).toContain('【上一轮任务的交接摘要】');
    expect(ctx).toContain('以磁盘上的实际文件为准');
    expect(ctx).toContain('做一个番茄钟');
  });

  it('空 handoff 不注入', () => {
    expect(renderHandoffContext('')).toBe('');
    expect(renderHandoffContext('  \n ')).toBe('');
  });

  it('超长 handoff 保留头尾并标注省略', () => {
    const long = `开头${'中'.repeat(HANDOFF_MAX_CHARS * 2)}结尾`;
    const clamped = clampHandoff(long);
    expect(clamped.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS + 20);
    expect(clamped.startsWith('开头')).toBe(true);
    expect(clamped.endsWith('结尾')).toBe(true);
    expect(clamped).toContain('中间省略');
  });

  it('从压缩边界消息里提取摘要正文，去掉用户原话块与结束语', () => {
    const boundary = [
      '[历史摘要] 这个任务从之前的对话继续：较早的过程已压缩成下面的交接摘要。',
      '',
      '【用户原话（原样保留）】',
      '做一个番茄钟',
      '---',
      '改成深色',
      '',
      '【交接摘要】',
      '## 1. 主要请求与意图',
      '做一个番茄钟并改成深色。',
      '',
      '## 9. 下一步',
      '改剩下的三个组件。',
      '',
      '接着「当前工作 / 下一步」把任务做完，不要向用户重复确认已经确认过的事。',
    ].join('\n');
    const handoff = extractHandoff(boundary);
    expect(handoff).toContain('## 1. 主要请求与意图');
    expect(handoff).toContain('改剩下的三个组件');
    // 用户原话块不重复存（下一轮从 messages 表重新取）；
    // 注意「改成深色」在摘要正文里也有，这里只断言原话块本身没被带进来。
    expect(handoff).not.toContain('【用户原话');
    expect(handoff).not.toContain('[历史摘要]');
    // 结尾那句话是渲染加的，不该当成摘要内容
    expect(handoff).not.toContain('不要向用户重复确认');
  });

  it('没有【交接摘要】标记时按原文存（本地兜底摘要没有标记）', () => {
    const local = '（模型摘要失败，这是本地整理的动作清单）\n- 调用 write_file dist/index.html';
    expect(extractHandoff(local)).toContain('调用 write_file');
  });
});

// ---------- issue #81 第 3 条：验收问题写进笔记 ----------
describe('验收问题并进笔记', () => {
  const CHECKS = [
    { name: 'verify.desktop.overflow', ok: false, detail: '桌面 1440 出现横向滚动条' },
    { name: 'verify.console', ok: true },
    { name: 'verify.mobile.overflow', ok: false, detail: '手机 390 出现横向滚动条' },
  ];

  it('把不通过的项写进「已知问题与下一步」，通过的项不写', () => {
    const merged = mergeFixIssues(FULL_NOTES, CHECKS, { round: 1 });
    expect(merged).toContain('自动验收未通过（第 1 轮验收）');
    expect(merged).toContain('桌面 1440 出现横向滚动条');
    expect(merged).toContain('手机 390 出现横向滚动条');
    // 通过的那项不能出现在问题清单里
    expect(merged).not.toContain('verify.console');
    // 原有内容还在
    expect(merged).toContain('用 localStorage 存会话状态');
  });

  it('笔记还没有「已知问题」这一节时补一节', () => {
    const partial = '## 做了什么\n做了首页。\n\n## 关键设计决定及原因\n纯前端。';
    const merged = mergeFixIssues(partial, CHECKS, { round: 2 });
    expect(merged).toContain('## 已知问题与下一步');
    expect(merged).toContain('自动验收未通过（第 2 轮验收）');
    expect(merged).toContain('做了首页');
  });

  it('全部通过时不改内容（不凭空造「未通过」）', () => {
    const merged = mergeFixIssues(FULL_NOTES, [{ name: 'a', ok: true }], { round: 1 });
    expect(merged).not.toContain('自动验收未通过');
    expect(merged).toBe(FULL_NOTES);
  });

  it('所有 fail 项的 detail 都写进去（没有 detail 就用 name）', () => {
    const merged = mergeFixIssues('', [{ name: 'verify.infra', ok: false }], { round: 1 });
    expect(merged).toContain('verify.infra');
  });

  it('alreadyHasFixIssues 能识别已经记过的那一轮（避免重复追加）', () => {
    const merged = mergeFixIssues(FULL_NOTES, CHECKS, { round: 1 });
    expect(alreadyHasFixIssues(merged, 1)).toBe(true);
    expect(alreadyHasFixIssues(merged, 2)).toBe(false);
    expect(alreadyHasFixIssues(FULL_NOTES, 1)).toBe(false);
  });

  it('并进问题后仍然受 1500 字上限约束', () => {
    const huge = NOTES_SECTIONS.map((name) => `## ${name}\n${'说明。'.repeat(300)}`).join('\n\n');
    const merged = mergeFixIssues(huge, CHECKS, { round: 1 });
    expect(merged.length).toBeLessThanOrEqual(NOTES_MAX_CHARS + 60);
  });
});
