// 记忆相关纯逻辑的单测（issue #82）：敏感信息过滤 / 注入预算 / 去重 / 搜索片段格式化。
// 不碰数据库、不调模型。
import { describe, expect, it } from 'vitest';
import { detectSensitive, sensitiveReason } from './memory-sensitive.js';
import {
  MEMORY_SIMILARITY_THRESHOLD,
  SEARCH_MAX_HITS,
  USER_PROFILE_MAX_TOKENS,
  bestUpdateTarget,
  buildUserProfile,
  contentSimilarity,
  formatSearchHits,
  makeSnippet,
  profileLinesOf,
  type ChatSearchHit,
  type MemoryEntry,
} from './memory-profile.js';
import { estimateTokens } from './history-budget.js';

describe('敏感信息过滤（issue #82 第 4 条）：五类都必须拦下', () => {
  it('身份证号（18 位 / 15 位 / 带 X）', () => {
    expect(detectSensitive('用户身份证 110101199003071234')?.kind).toBe('id-card');
    expect(detectSensitive('身份证号是 110101900307123')?.kind).toBe('id-card');
    expect(detectSensitive('我的证件 11010119900307123X')?.kind).toBe('id-card');
  });

  it('手机号（11 位，含分隔写法）', () => {
    expect(detectSensitive('手机 13812345678')?.kind).toBe('phone');
    expect(detectSensitive('联系我 138-1234-5678')?.kind).toBe('phone');
    expect(detectSensitive('电话是 189 1234 5678')?.kind).toBe('phone');
  });

  it('银行卡号（16~19 位，4/5/6 开头）', () => {
    expect(detectSensitive('卡号 6222021234567890123')?.kind).toBe('bank-card');
    expect(detectSensitive('卡号 4111 1111 1111 1111')?.kind).toBe('bank-card');
  });

  it('密码 / 密钥 / 令牌（显式口令 + 常见密钥形状）', () => {
    expect(detectSensitive('数据库密码是 abc12345')?.kind).toBe('secret');
    expect(detectSensitive('password: hunter2xyz')?.kind).toBe('secret');
    // 下面两个是「密钥形状」的样例，故意拆成字符串拼接：
    //   - 不能让字面量本身符合 CI secret scan 的规则（那个扫描不认「这是测试数据」）
    //   - 长度仍要满足我们自己的正则（ghp_ 后面 ≥20 位、BEGIN/END 头尾齐全）
    expect(detectSensitive(`token ghp_${'abcdefghijklmnopqrstuvwxy'}`)?.kind).toBe('secret');
    expect(detectSensitive(`-----BEGIN ${'RSA PRIVATE KEY'}-----`)?.kind).toBe('secret');
  });

  it('健康 / 医疗信息', () => {
    expect(detectSensitive('我母亲在做化疗')?.kind).toBe('health');
    expect(detectSensitive('我有高血压')?.kind).toBe('health');
    expect(detectSensitive('孩子确诊了哮喘')?.kind).toBe('health');
  });

  it('正常偏好不会被误判（宁可少拦也不要滥杀）', () => {
    for (const text of [
      '用户做跨境电商，主营母婴品类',
      '喜欢深色简洁风格，主色 #1a1a1a',
      '常做 5 页以内的演示文稿',
      '店铺叫「冬夜咖啡」，在杭州',
      '年龄 40 岁，预算 500 元',
      '习惯把按钮放在右下角',
    ]) {
      expect(detectSensitive(text), text).toBeNull();
    }
  });

  it('sensitiveReason 只给原因，不回显原文（日志里不能出现原文）', () => {
    const reason = sensitiveReason('手机 13812345678');
    expect(reason).toBe('包含手机号');
    expect(reason).not.toContain('13812345678');
  });
});

describe('注入预算（issue #82 第 1 条：≤ 500 token）', () => {
  const memory = (id: number, topic: string, content: string): MemoryEntry => ({ id, topic, content });

  it('没有记忆也没有画像时返回 null（不注入空段）', () => {
    expect(buildUserProfile([], null)).toBeNull();
  });

  it('有记忆时拼成「关于这个用户」+ 主题列表', () => {
    const profile = buildUserProfile([memory(1, '工作', '做跨境电商，主营母婴')], null)!;
    expect(profile).toContain('# 关于这个用户');
    expect(profile).toContain('## 他告诉过我们的事');
    expect(profile).toContain('- [工作] 做跨境电商，主营母婴');
  });

  it('有使用画像时带「常见用法」两行（最常做 / 最近）', () => {
    const profile = buildUserProfile([], {
      topTypes: [
        { type: 'site', count: 8 },
        { type: 'slides', count: 3 },
      ],
      recentTasks: ['做一个咖啡馆介绍页', '做一份周报'],
    })!;
    expect(profile).toContain('## 常见用法');
    expect(profile).toContain('最常做：网页（8 次）、演示文稿（3 次）');
    expect(profile).toContain('最近：做一个咖啡馆介绍页、做一份周报');
  });

  it('记忆很多时总长仍 ≤ 500 估算 token（截掉较早的条目）', () => {
    const many = Array.from({ length: 50 }, (_, i) => memory(i + 1, '偏好', `喜欢第${i + 1}种配色方案，${'细节'.repeat(40)}`));
    const profile = buildUserProfile(many, {
      topTypes: [{ type: 'site', count: 8 }],
      recentTasks: ['最近一个任务'],
    })!;
    expect(estimateTokens(profile)).toBeLessThanOrEqual(USER_PROFILE_MAX_TOKENS);
    // 保留了最新的几条（列表按 updated_at 倒序传入，第 1 条是最新）
    expect(profile).toContain('第1种配色');
  });

  it('profileLinesOf：没有数据时为空数组', () => {
    expect(profileLinesOf(null)).toEqual([]);
    expect(profileLinesOf({ topTypes: [], recentTasks: [] })).toEqual([]);
  });
});

describe('去重：同主题相似就更新（issue #82「同主题已有相似条目时更新而不是新增」）', () => {
  it('改写同一件事 → 命中更新（相似度 ≥ 阈值）', () => {
    expect(contentSimilarity('做跨境电商，主营母婴用品', '做跨境电商，主营母婴')).toBeGreaterThanOrEqual(
      MEMORY_SIMILARITY_THRESHOLD,
    );
  });

  it('不同的事 → 不命中（不合并）', () => {
    expect(contentSimilarity('喜欢深色简洁风格', '做跨境电商')).toBeLessThan(MEMORY_SIMILARITY_THRESHOLD);
  });

  it('bestUpdateTarget：同主题内挑相似度最高的那条', () => {
    const existing = [
      { id: 1, topic: '工作', content: '做跨境电商，主营母婴用品' },
      { id: 2, topic: '工作', content: '每周三开选品会' },
      { id: 3, topic: '偏好', content: '喜欢深色简洁风格' },
    ];
    expect(bestUpdateTarget(existing, { topic: '工作', content: '做跨境电商，主营母婴' })?.id).toBe(1);
    expect(bestUpdateTarget(existing, { topic: '偏好', content: '喜欢深色简洁风格' })?.id).toBe(3);
    // 跨主题不合并
    expect(bestUpdateTarget(existing, { topic: '风格', content: '做跨境电商，主营母婴' })).toBeNull();
    // 同主题但内容不同 → 新增
    expect(bestUpdateTarget(existing, { topic: '工作', content: '喜欢用 Notion 记笔记' })).toBeNull();
  });
});

describe('搜索结果的呈现（issue #82 第 2 条：最多 5 条片段）', () => {
  const hit = (i: number): ChatSearchHit => ({
    conversationId: `conv-${i}`,
    title: `会话 ${i}`,
    snippet: `片段 ${i}`,
    at: `2026-11-${String(i + 10).padStart(2, '0')}T10:00:00.000Z`,
  });

  it('最多 5 条，带标题 + 日期 + 片段，并提醒别编造', () => {
    const text = formatSearchHits(Array.from({ length: 9 }, (_, i) => hit(i)));
    expect(text).toContain('不要编造没搜到的内容');
    expect(text.split('\n').filter((l) => l.match(/^\d+\. /)).length).toBe(SEARCH_MAX_HITS);
    expect(text).toContain('《会话 0》2026-11-10：片段 0');
  });

  it('没搜到给一句明确的话（不是空串）', () => {
    expect(formatSearchHits([])).toBe('过去的对话里没有找到相关内容。');
  });

  it('makeSnippet 围绕关键词截取并压成一行', () => {
    const body = `${'前面的内容'.repeat(30)}深色主题${'后面的内容'.repeat(30)}`;
    const snippet = makeSnippet(body, '深色主题', 40);
    expect(snippet).toContain('深色主题');
    expect(snippet).not.toContain('\n');
    // 关键词在开头附近时不加前导省略号
    expect(makeSnippet('深色主题最重要', '深色主题', 40)).not.toMatch(/^…/);
  });
});
