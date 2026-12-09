import { describe, expect, it } from 'vitest';
import { applyTemplateFields, templateFields } from './template-fields.js';
import { TEMPLATES, fullPrompt } from './templates.js';
import { conversationGroup } from './panels.js';

const prompt = [
  '帮我做一个产品官网。',
  '产品名：[产品名]',
  '一句话定位：[例如 让小团队十分钟上线官网]',
  '价格：[免费价格] / [专业价格]',
  '三个功能：[功能 1]、[功能 2]',
  '受众：[例如 独立开发者]',
  '首屏大字写「[产品名]」，副标题面向 [受众]。',
].join('\n');

describe('templateFields', () => {
  it('取变量前的标签，示例变量给 example，一行多个变量各用原文', () => {
    const fields = templateFields(prompt);
    expect(fields.map((f) => f.label)).toEqual(['产品名', '一句话定位', '免费价格', '专业价格', '功能 1', '功能 2', '受众']);
    expect(fields[1]!.example).toBe('让小团队十分钟上线官网');
    // 正文里的 [受众] 引用的是「受众：[例如 …]」这一项
    expect(fields[6]!.aliases).toEqual(['受众']);
  });

  it('代入填写值（含别名、重复出现），没填的保留方括号并提示模型', () => {
    const out = applyTemplateFields(prompt, { 产品名: '拾光', '例如 独立开发者': '设计师' }, '要深色');
    expect(out).toContain('产品名：拾光');
    expect(out).toContain('首屏大字写「拾光」，副标题面向 设计师。');
    expect(out).toContain('[免费价格]');
    expect(out).toContain('请结合上下文合理设定');
    expect(out.endsWith('补充要求：要深色')).toBe(true);
  });

  it('全部填完就不加提示；不需要提示时也可以关掉', () => {
    const all = Object.fromEntries(templateFields(prompt).map((f) => [f.key, 'x']));
    expect(applyTemplateFields(prompt, all)).not.toContain('合理设定');
    expect(applyTemplateFields(prompt, {}, '', false)).not.toContain('合理设定');
  });

  it('每个内置模板都能解析出填写项，标签不为空', () => {
    for (const template of TEMPLATES) {
      const fields = templateFields(fullPrompt(template));
      expect(fields.length, template.id).toBeGreaterThan(0);
      for (const field of fields) expect(field.label.trim(), template.id).not.toBe('');
    }
  });
});

describe('conversationGroup', () => {
  const now = new Date(2026, 11, 9, 10, 0).getTime();
  it('按本地日历日分组', () => {
    expect(conversationGroup(new Date(2026, 11, 9, 0, 5).toISOString(), now)).toBe('today');
    expect(conversationGroup(new Date(2026, 11, 8, 23, 50).toISOString(), now)).toBe('yesterday');
    expect(conversationGroup(new Date(2026, 11, 3).toISOString(), now)).toBe('week');
    expect(conversationGroup(new Date(2026, 10, 20).toISOString(), now)).toBe('month');
    expect(conversationGroup(new Date(2026, 5, 1).toISOString(), now)).toBe('older');
  });
});
