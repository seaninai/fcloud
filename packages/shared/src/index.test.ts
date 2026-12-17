import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_KINDS,
  MAX_TASK_ATTEMPTS,
  OFFICE_TASK_TYPES,
  QUEUES,
  REDIS_KEYS,
  TASK_TYPES,
  isOfficeTaskType,
  isTerminal,
  parseTaskMessage,
  queueForType,
  taskMessage,
} from './index.js';

describe('shared contracts', () => {
  it('routes video to the render queue', () => {
    expect(queueForType('video')).toBe(QUEUES.render);
    expect(queueForType('site')).toBe(QUEUES.tasks);
  });

  it('routes office documents to the normal task queue (issue #44)', () => {
    expect(queueForType('docx')).toBe(QUEUES.tasks);
    expect(queueForType('xlsx')).toBe(QUEUES.tasks);
  });

  it('knows the office task types', () => {
    expect([...OFFICE_TASK_TYPES]).toEqual(['docx', 'xlsx']);
    expect(isOfficeTaskType('docx')).toBe(true);
    expect(isOfficeTaskType('xlsx')).toBe(true);
    expect(isOfficeTaskType('site')).toBe(false);
    expect(isOfficeTaskType('video')).toBe(false);
    // 每个 Office 类型都在 TaskType 里（漏加会让 api 拒收）
    for (const type of OFFICE_TASK_TYPES) expect(TASK_TYPES).toContain(type);
  });

  it('has artifact kinds for office documents (issue #44) and slides exports (2026-12)', () => {
    expect(ARTIFACT_KINDS).toContain('docx');
    expect(ARTIFACT_KINDS).toContain('xlsx');
    expect(ARTIFACT_KINDS).toContain('pptx');
    expect(ARTIFACT_KINDS).toContain('pdf');
  });

  it('knows terminal statuses', () => {
    expect(isTerminal('done')).toBe(true);
    expect(isTerminal('running')).toBe(false);
  });

  it('builds redis keys', () => {
    expect(REDIS_KEYS.progressChannel('abc')).toBe('progress:abc');
    expect(REDIS_KEYS.turnActive('abc')).toBe('turn-active:abc');
  });

  // ---------- 任务消息（issue #67：api 构造、worker 解析共用同一份） ----------

  it.each(TASK_TYPES)('taskMessage / parseTaskMessage 对 %s 往返一致', (type) => {
    const message = taskMessage('t1', type, 1);
    expect(message).toEqual({ v: 1, taskId: 't1', type, attempt: 1 });
    // api 发出去的是 Buffer，worker 收到的也是 Buffer
    expect(parseTaskMessage(Buffer.from(JSON.stringify(message)))).toEqual(message);
  });

  it('parseTaskMessage 拒绝各种坏消息', () => {
    const cases = [
      null,
      undefined,
      Buffer.from(''),
      Buffer.from('{'),
      Buffer.from('null'),
      Buffer.from('[]'),
      JSON.stringify({ v: 2, taskId: 't1', type: 'site', attempt: 1 }),
      JSON.stringify({ v: 1, type: 'site', attempt: 1 }),
      JSON.stringify({ v: 1, taskId: '', type: 'site', attempt: 1 }),
      JSON.stringify({ v: 1, taskId: 't1', type: 'pdf', attempt: 1 }),
      JSON.stringify({ v: 1, taskId: 't1', type: 'site', attempt: -1 }),
      JSON.stringify({ v: 1, taskId: 't1', type: 'site', attempt: 'abc' }),
    ];
    for (const input of cases) {
      expect(parseTaskMessage(input)).toBeNull();
    }
  });

  it('parseTaskMessage 接受字符串与 Buffer 两种输入', () => {
    const json = JSON.stringify({ v: 1, taskId: 't9', type: 'docx', attempt: 2 });
    expect(parseTaskMessage(json)).toEqual({ v: 1, taskId: 't9', type: 'docx', attempt: 2 });
    expect(parseTaskMessage(Buffer.from(json))).toEqual({ v: 1, taskId: 't9', type: 'docx', attempt: 2 });
  });

  it('attempt 会被截成整数（broker 可能给浮点）', () => {
    const parsed = parseTaskMessage(JSON.stringify({ v: 1, taskId: 't1', type: 'site', attempt: 2.9 }));
    expect(parsed?.attempt).toBe(2);
  });

  it('MAX_TASK_ATTEMPTS 与重试语义一致（attempt 从 1 开始）', () => {
    expect(MAX_TASK_ATTEMPTS).toBe(3);
    // attempt=0 也允许解析（CONTRACTS §3：api 发 1，但历史数据/手动投递可能给 0）
    expect(parseTaskMessage(JSON.stringify({ v: 1, taskId: 't1', type: 'site', attempt: 0 }))?.attempt).toBe(0);
  });
});

describe('3.15.9 TaskMessage 的 resume / pausedSince', () => {
  it('保留合法值，丢弃非法值；老消息不受影响', async () => {
    const { parseTaskMessage } = await import('./index.js');
    expect(parseTaskMessage(JSON.stringify({ v: 1, taskId: 't', type: 'site', attempt: 2, resume: true, pausedSince: 123 })))
      .toEqual({ v: 1, taskId: 't', type: 'site', attempt: 2, resume: true, pausedSince: 123 });
    expect(parseTaskMessage(JSON.stringify({ v: 1, taskId: 't', type: 'site', attempt: 1, resume: 'yes', pausedSince: -5 })))
      .toEqual({ v: 1, taskId: 't', type: 'site', attempt: 1 });
  });
});

describe('3.20 normalizeAskUser', () => {
  it('去空、去重、截断，保留 2–4 个；不合法返回 null', async () => {
    const { normalizeAskUser } = await import('./index.js');
    expect(normalizeAskUser({ question: ' 选哪个？ ', options: [' A ', 'A', '', 'B', 'C', 'D', 'E'] }))
      .toEqual({ question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }, { label: 'D' }] });
    expect(normalizeAskUser({ question: 'q', options: ['only'] })).toBeNull();
    expect(normalizeAskUser({ question: '', options: ['a', 'b'] })).toBeNull();
    expect(normalizeAskUser({ question: 'q', options: 'a,b' })).toBeNull();
    expect(normalizeAskUser(null)).toBeNull();
  });
});

describe('3.22 选择题', () => {
  it('normalizeAskUser：字符串（旧）和对象选项都收；按标题去重；说明截断', async () => {
    const { normalizeAskUser } = await import('./index.js');
    expect(normalizeAskUser({ question: ' q ', options: ['a', { label: 'b', description: '  说明\n第二行 ' }, { label: 'a', description: 'dup' }] }))
      .toEqual({ question: 'q', options: [{ label: 'a' }, { label: 'b', description: '说明 第二行' }] });
    expect(normalizeAskUser({ question: 'q', options: [{ label: 'x'.repeat(80), description: 'y'.repeat(200) }, 'b'] })!.options[0])
      .toEqual({ label: 'x'.repeat(60), description: 'y'.repeat(120) });
    expect(normalizeAskUser({ question: 'q', options: [{ description: '没有标题' }, 'b'] })).toBeNull();
  });

  it('stripAskQuestion：只去掉最后一次出现的原句', async () => {
    const { stripAskQuestion } = await import('./index.js');
    expect(stripAskQuestion('上传时公式丢了。\n\n怎么处理？', '怎么处理？')).toBe('上传时公式丢了。');
    expect(stripAskQuestion('怎么处理？', '怎么处理？')).toBe('');
    expect(stripAskQuestion('别的话', '怎么处理？')).toBe('别的话');
  });
});

