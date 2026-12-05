// parseTaskMessage：每种任务类型都必须能解析，否则 dispatch 会把它当毒消息 ack 丢掉，
// 任务永远停在 queued（#44 加 docx/xlsx 时线上真出过，见 #63）。
//
// issue #67：解析函数已挪到 packages/shared，api 与 worker 共用同一份。
// 这个用例保留在 worker 侧——它守护的是「worker 真的能解析 api 发出的消息」这件事，
// 只是现在断言的是 shared 的实现（worker 通过 ./rabbit.js 转出同一个函数）。
import { describe, expect, it } from 'vitest';
import { TASK_TYPES, parseTaskMessage as parseFromShared } from '@fcloud/shared';
import { parseTaskMessage } from './rabbit.js';

const raw = (obj: unknown): Buffer => Buffer.from(JSON.stringify(obj));

describe('parseTaskMessage', () => {
  it('worker 转出的就是 shared 里那个函数（不是又抄了一份）', () => {
    expect(parseTaskMessage).toBe(parseFromShared);
  });

  it.each(TASK_TYPES)('认得任务类型 %s', (type) => {
    expect(parseTaskMessage(raw({ v: 1, taskId: 't1', type, attempt: 1 }))).toEqual({ v: 1, taskId: 't1', type, attempt: 1 });
  });

  it('未知类型、缺字段、坏 JSON 都返回 null', () => {
    expect(parseTaskMessage(raw({ v: 1, taskId: 't1', type: 'pdf', attempt: 1 }))).toBeNull();
    expect(parseTaskMessage(raw({ v: 1, type: 'site', attempt: 1 }))).toBeNull();
    expect(parseTaskMessage(Buffer.from('{'))).toBeNull();
  });

  it('也接受字符串输入（api 集成测试直接用队列里的 payload 断言）', () => {
    expect(parseTaskMessage('{"v":1,"taskId":"t1","type":"xlsx","attempt":2}')).toEqual({
      v: 1,
      taskId: 't1',
      type: 'xlsx',
      attempt: 2,
    });
  });
});
