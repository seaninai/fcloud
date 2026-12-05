// 断线事件的接线（issue #101 第 1 条）。
//
// 线上事故的关键盲点：**connection 的 close/error 事件是否处理了**。
// broker 整个重启时先断的是 connection（不是 channel），如果只监听 channel，
// worker 就永远收不到「断开」信号，也就不会重连 —— 这正是「再没报断开、也没再重连」。
//
// 这个文件用假的 amqplib 连接来断言：
//   1. connection 的 close 会触发 onDisconnect
//   2. connection 的 error 也会触发
//   3. channel 的 close / error 同样会触发
//   4. 旧一代连接的迟到事件不会把新连接清掉（issue #101 的隐蔽坑）
//   5. isConsuming 在断线后返回 false，恢复后返回 true
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

/** 假 channel：有 prefetch / consume / cancel / assertQueue / checkQueue / publish。 */
class FakeChannel extends EventEmitter {
  closed = false;
  prefetch = vi.fn(async () => {});
  publish = vi.fn(() => true);
  ack = vi.fn();
  nack = vi.fn();
  async consume(queue: string): Promise<{ consumerTag: string }> {
    return { consumerTag: `tag-${queue}` };
  }
  async cancel(): Promise<void> {}
  async close(): Promise<void> {
    this.closed = true;
    this.emit('close');
  }
  async assertQueue(): Promise<Record<string, number>> {
    return { queue: 0 };
  }
  async checkQueue(): Promise<Record<string, number>> {
    return { messageCount: 0 };
  }
}

/** 假 connection：createChannel 返回一个新的 FakeChannel。 */
class FakeModel extends EventEmitter {
  closed = false;
  channels: FakeChannel[] = [];
  async createChannel(): Promise<FakeChannel> {
    const ch = new FakeChannel();
    this.channels.push(ch);
    return ch;
  }
  async close(): Promise<void> {
    this.closed = true;
    this.emit('close');
  }
}

/** 每次 connect 都给出一个新的假连接（模拟重连）。 */
const connections: FakeModel[] = [];
let connectFailures = 0;

vi.mock('amqplib', () => ({
  default: {
    async connect() {
      if (connectFailures > 0) {
        connectFailures -= 1;
        throw new Error('ECONNREFUSED 模拟 broker 未就绪');
      }
      const m = new FakeModel();
      connections.push(m);
      return m;
    },
  },
}));

const { createQueue } = await import('./rabbit.js');
const { reconnectWithBackoff } = await import('./reconnect.js');

const onTask = async (): Promise<void> => {};
const onRender = async (): Promise<void> => {};

beforeEach(() => {
  connections.length = 0;
  connectFailures = 0;
});

describe('断线事件接线（#101）', () => {
  it('connection close 触发 onDisconnect（broker 重启先断 connection）', async () => {
    const queue = createQueue('amqp://fake', { prefetchTasks: 5 });
    const reasons: string[] = [];
    queue.onDisconnect((r) => reasons.push(r));
    await queue.consume({ onTask, onRender });

    connections[0]!.emit('close');

    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('connection closed');
  });

  it('connection error 也触发（不只是 close）', async () => {
    const queue = createQueue('amqp://fake', { prefetchTasks: 5 });
    const reasons: string[] = [];
    queue.onDisconnect((r) => reasons.push(r));
    await queue.consume({ onTask, onRender });

    connections[0]!.emit('error', new Error('heartbeat timeout'));

    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('heartbeat timeout');
  });

  it('channel close / error 同样触发', async () => {
    const queue = createQueue('amqp://fake', { prefetchTasks: 5 });
    const reasons: string[] = [];
    queue.onDisconnect((r) => reasons.push(r));
    await queue.consume({ onTask, onRender });

    connections[0]!.channels[0]!.emit('close');
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('channel closed');

    // 重新建一个 consumer 再测 error
    reasons.length = 0;
    await queue.consume({ onTask, onRender });
    connections[1]!.channels[1]!.emit('error', new Error('channel crash'));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('channel crash');
  });

  it('旧一代连接的迟到 close 不会清掉新连接（issue #101 的隐蔽坑）', async () => {
    const queue = createQueue('amqp://fake', { prefetchTasks: 5 });
    await queue.consume({ onTask, onRender });
    const oldModel = connections[0]!;

    // 断线 → 重连（新 connection）
    oldModel.emit('close');
    await queue.consume({ onTask, onRender });
    const newModel = connections[1]!;
    expect(newModel).not.toBe(oldModel);
    expect(queue.isConsuming().ok).toBe(true);

    // 旧连接再晚到一次 close：不能把新连接清掉
    oldModel.emit('close');
    expect(queue.isConsuming().ok, '旧连接的迟到事件不应影响新连接').toBe(true);
    expect(connections).toHaveLength(2);
  });
});

describe('消费者自检（#101 第 2 条）', () => {
  it('正常消费时 isConsuming 为 true', async () => {
    const queue = createQueue('amqp://fake', { prefetchTasks: 5 });
    await queue.consume({ onTask, onRender });
    expect(queue.isConsuming()).toEqual({ ok: true });
  });

  it('断线后 isConsuming 为 false（自检据此判断）', async () => {
    const queue = createQueue('amqp://fake', { prefetchTasks: 5 });
    await queue.consume({ onTask, onRender });
    connections[0]!.emit('close');
    const state = queue.isConsuming();
    expect(state.ok).toBe(false);
    expect(state.reason).toBeTruthy();
  });

  it('cancelConsumers 之后 isConsuming 为 false（暂停领任务不算健康）', async () => {
    const queue = createQueue('amqp://fake', { prefetchTasks: 5 });
    await queue.consume({ onTask, onRender });
    await queue.cancelConsumers();
    expect(queue.isConsuming().ok).toBe(false);
  });

  it('没有主动 consume 过时 isConsuming 为 false', () => {
    const queue = createQueue('amqp://fake', { prefetchTasks: 5 });
    expect(queue.isConsuming().ok).toBe(false);
  });
});

describe('重连后用退避循环能恢复消费（#101 的端到端逻辑）', () => {
  it('broker 短暂不可用：退避重试后 consumers 恢复', async () => {
    const queue = createQueue('amqp://fake', { prefetchTasks: 5 });
    await queue.consume({ onTask, onRender });
    connections[0]!.emit('close');
    expect(queue.isConsuming().ok).toBe(false);

    // 模拟 broker 还没起来：前两次连接失败
    connectFailures = 2;
    const result = await reconnectWithBackoff({
      connect: async () => {
        await queue.consume({ onTask, onRender });
      },
      isStopped: () => false,
      sleep: async () => {},
      random: () => 0.5,
    });

    expect(result).toEqual({ ok: true });
    expect(queue.isConsuming().ok).toBe(true);
    // 第一次失败 + 第二次失败 + 第三次成功 = 新建了 1 个连接（前两次 connect 抛错，没建）
    expect(connections).toHaveLength(2);
  });

  it('连续重启两次（第二次在第一次恢复后立刻发生）仍能恢复', async () => {
    const queue = createQueue('amqp://fake', { prefetchTasks: 5 });
    await queue.consume({ onTask, onRender });

    // 第一次断线 + 重连
    connections[0]!.emit('close');
    await reconnectWithBackoff({
      connect: async () => queue.consume({ onTask, onRender }),
      isStopped: () => false,
      sleep: async () => {},
    });
    expect(queue.isConsuming().ok).toBe(true);

    // 立刻第二次断线 + 重连（issue 要求「第二次在第一次重连成功后 1 秒内」）
    connections[1]!.emit('close');
    expect(queue.isConsuming().ok).toBe(false);
    await reconnectWithBackoff({
      connect: async () => queue.consume({ onTask, onRender }),
      isStopped: () => false,
      sleep: async () => {},
    });

    expect(queue.isConsuming().ok, '两次重启后消费者都应恢复').toBe(true);
    expect(connections).toHaveLength(3);
  });
});
