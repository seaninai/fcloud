// worker 侧「关于这个用户」注入的单测（issue #82 第 5 条）。
// 纯函数 + 假 db，不碰真库。
import { describe, expect, it } from 'vitest';
import {
  USER_PROFILE_MAX_TOKENS,
  buildTaskUserProfile,
  estimateTokens,
  loadTaskUserProfile,
} from './user-profile.js';
import { systemPromptForTask, systemPromptWithUserProfile } from './prompts.js';

describe('buildTaskUserProfile：形状与 api 侧一致', () => {
  it('没有记忆也没有画像 → null（不注入空段）', () => {
    expect(buildTaskUserProfile({ memories: [], topTypes: [], recentTasks: [] })).toBeNull();
  });

  it('有记忆时输出「关于这个用户」+ 主题行', () => {
    const text = buildTaskUserProfile({
      memories: [{ topic: '工作', content: '做跨境电商，主营母婴' }],
      topTypes: [],
      recentTasks: [],
    })!;
    expect(text).toContain('# 关于这个用户');
    expect(text).toContain('- [工作] 做跨境电商，主营母婴');
  });

  it('有任务统计时带「常见用法」', () => {
    const text = buildTaskUserProfile({
      memories: [],
      topTypes: [{ type: 'site', count: 5 }],
      recentTasks: ['咖啡馆首页', '周报'],
    })!;
    expect(text).toContain('最常做：网页（5 次）');
    expect(text).toContain('最近：咖啡馆首页、周报');
  });

  it('记忆很多时总长仍 ≤ 500 估算 token', () => {
    const memories = Array.from({ length: 50 }, (_, i) => ({
      topic: '偏好',
      content: `第${i + 1}条：${'喜欢深色简洁风格'.repeat(8)}`,
    }));
    const text = buildTaskUserProfile({ memories, topTypes: [{ type: 'site', count: 3 }], recentTasks: ['最近任务'] })!;
    expect(estimateTokens(text)).toBeLessThanOrEqual(USER_PROFILE_MAX_TOKENS);
  });

  it('estimateTokens 与 api 同口径', () => {
    expect(estimateTokens('你好')).toBe(2);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('')).toBe(0);
  });
});

describe('loadTaskUserProfile：只读、按开关决定注入', () => {
  const fakeDb = (inputs: { memories: Array<{ topic: string; content: string }>; topTypes: Array<{ type: string; count: number }>; recentTasks: string[] } | null) => ({
    calls: [] as unknown[],
    async getUserProfileInputs(opts: { userId: number; conversationId: string }) {
      this.calls.push(opts);
      return inputs;
    },
  });

  it('db 返回 null（无痕 / 关闭 / 查不到）→ 不注入', async () => {
    expect(await loadTaskUserProfile(fakeDb(null), { userId: 1, conversationId: 'c1' })).toBeNull();
  });

  it('db 有数据 → 拼出注入段', async () => {
    const text = await loadTaskUserProfile(
      fakeDb({ memories: [{ topic: '工作', content: '做跨境电商' }], topTypes: [], recentTasks: [] }),
      { userId: 1, conversationId: 'c1' },
    );
    expect(text).toContain('做跨境电商');
  });

  it('传入的是任务自己的 userId / conversationId（不会读别人的）', async () => {
    const db = fakeDb({ memories: [], topTypes: [], recentTasks: [] });
    await loadTaskUserProfile(db, { userId: 7, conversationId: 'conv-7' });
    expect(db.calls).toEqual([{ userId: 7, conversationId: 'conv-7' }]);
  });
});

describe('systemPromptWithUserProfile：拼在任务提示词后面', () => {
  it('没有画像时等于原提示词', () => {
    expect(systemPromptWithUserProfile('site', null)).toBe(systemPromptForTask('site'));
    expect(systemPromptWithUserProfile('site', '   ')).toBe(systemPromptForTask('site'));
  });

  it('有画像时追加在末尾（交付要求仍在前面）', () => {
    const base = systemPromptForTask('site');
    const combined = systemPromptWithUserProfile('site', '# 关于这个用户\n- [工作] 做跨境电商');
    expect(combined.startsWith(base)).toBe(true);
    expect(combined.length).toBeGreaterThan(base.length);
    expect(combined.endsWith('# 关于这个用户\n- [工作] 做跨境电商')).toBe(true);
  });

  it('不同类型的任务各自前缀正确', () => {
    const docx = systemPromptWithUserProfile('docx', '# 关于这个用户');
    expect(docx.startsWith(systemPromptForTask('docx'))).toBe(true);
  });
});
