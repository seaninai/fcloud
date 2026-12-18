// RabbitMQ 层（CONTRACTS §3）：声明三个队列、按 type 路由、重试投递。
// 队列参数必须与 @fcloud/shared 的 QUEUE_OPTIONS 一致，否则和别的消费者声明冲突。
import amqp from 'amqplib';
import type { Channel, ChannelModel, ConsumeMessage } from 'amqplib';
import type { TaskMessage } from '@fcloud/shared';
// 消息体的类型与解析都在 shared（issue #67）：api 构造、worker 解析共用同一份。
// 不要再在这个文件里写第二份格式或类型清单——#63 就是 worker 那份写死的清单
// 漏了 docx/xlsx，线上 xlsx 任务被当毒消息 ack 掉、永远停在 queued。
import { MAX_TASK_ATTEMPTS, QUEUES, QUEUE_OPTIONS, parseTaskMessage, queueForType } from '@fcloud/shared';

// 保持原有导出路径可用（worker 内部与测试都从 ./rabbit.js 取）
export { parseTaskMessage };

export interface QueueOptions {
  prefetchTasks: number;
}

/** 一条待处理的投递（消息体 + 所属 channel + 原始 ConsumeMessage，ack 用）。 */
export interface Delivery {
  message: TaskMessage;
  raw: ConsumeMessage;
  /** 消息是否被 broker 重投过：true = 上一个 worker 没 ack（崩了/被杀），任务是「崩溃恢复」而不是新任务。 */
  redelivered: boolean;
  /** ack / nack 通过闭包交给 lifecycle：它负责在「业务状态落库之后」才调用。 */
  ack(): void;
  /**
   * 这条 delivery 是否还能 ack（2026-12 事故）。
   *
   * channel 被 broker 关掉后（consumer_timeout 超时 / 连接断），ack 一个旧 tag 会抛错，
   * 而且 broker 已经把消息退回队列了 —— 根本不需要 ack。
   * 返回 false 时 lifecycle 跳过 ack，状态照常落库，重投过来的那条靠「终态跳过」消化。
   * 可选：不提供时按「可用」处理（老调用方 / 单测）。
   */
  isChannelOpen?(): boolean;
}

export interface QueueClient {
  /** 声明三个队列（启动时一次）；返回实际声明结果。 */
  assertQueues(): Promise<void>;
  /**
   * 开始消费。
   * render 队列 prefetch=1；tasks 队列 prefetch=opts.prefetchTasks。
   * handler 返回后由调用方决定 ack/nack（这里只在 handler 抛错时兜底）。
   */
  consume(opts: {
    onTask: (delivery: Delivery) => Promise<void>;
    onRender: (delivery: Delivery) => Promise<void>;
  }): Promise<void>;
  /** 停止领新消息（优雅退出用，最多等 in-flight 结束）。 */
  cancelConsumers(): Promise<void>;
  /** 投递到 fcloud.retry（TTL 到期后死信回 tasks）；attempt 由调用方决定。 */
  publishRetry(message: TaskMessage, headers?: Record<string, unknown>): Promise<void>;
  /** 直接投递到任务队列（测试 / 手动发消息用）。 */
  publishTask(message: TaskMessage): Promise<void>;
  /** 队列堆积长度（可选，管理用途）。 */
  queueDepth(queue: string): Promise<number>;
  /**
   * 连接或通道断开时的回调（close / error）。
   * 已经进了 handler 的任务不会自己停，调用方要据此中止它们并销毁沙箱——
   * 否则 worker 与 broker 失联后任务会一直空转到超时。
   *
   * issue #101：**connection 与 channel 的 close / error 都会触发**。
   * 线上事故里 broker 整个重启，connection 先断；只监听 channel 就会漏。
   */
  onDisconnect(handler: (reason: string) => void): void;
  /**
   * 消费者是否还健康（issue #101 的自检用它）。
   *
   * 「健康」= 两个 consumer 都登记着 + 各自的 channel 没关闭 + connection 没关闭。
   * 返回 false 时调用方应重连；连续多次 false 由调用方决定退出（见 main.ts）。
   * 只看本地状态、不走网络，所以每 30 秒调一次也不贵。
   */
  isConsuming(): { ok: boolean; reason?: string };
  close(): Promise<void>;
}

export function createQueue(url: string, opts: QueueOptions): QueueClient {
  let model: ChannelModel | null = null;
  let channel: Channel | null = null;
  let renderChannel: Channel | null = null;
  const consumers: Array<{ ch: Channel; tag: string }> = [];
  const disconnectHandlers: Array<(reason: string) => void> = [];

  /**
   * 连接「代次」（issue #101）。
   *
   * 为什么需要它：重连之后，**旧** connection 的 close 事件可能还会晚到一次。
   * 如果那种事件照样执行 forget()，就会把**新**连接刚建好的 channel / model 置空，
   * 于是消费者看起来「消失了」——线上那种「再没报断开、也没再重连」正是这一类。
   * 所以每个 watch 闭包记住自己那一代的编号，只有编号仍是最新时才清理。
   */
  let generation = 0;

  const emitDisconnect = (reason: string): void => {
    for (const handler of disconnectHandlers) {
      try {
        handler(reason);
      } catch {
        /* 回调自己的错误不影响其它回调 */
      }
    }
  };

  /**
   * 断线后清掉失效引用，否则 connect() 会一直返回那个已经关掉的 channel。
   * 只清除**自己这一代**的引用（见 generation 的说明）。
   */
  function forget(reason: string, gen: number): void {
    if (gen !== generation) return; // 旧一代的迟到事件：忽略，别碰新连接
    emitDisconnect(reason);
    channel = null;
    renderChannel = null;
    model = null;
    consumers.length = 0;
    // 代次 +1：之后旧连接的任何事件都不再被当作「当前连接」处理
    generation += 1;
  }

  /** 给连接和每个通道挂断线监听：close 与 error 都要处理（issue #101 第 1 条）。 */
  const watch = (label: string, conn: ChannelModel | Channel, gen: number): void => {
    conn.on('close', () => forget(`${label} closed`, gen));
    conn.on('error', (e: Error) => forget(`${label} error: ${e.message}`, gen));
  };

  const connect = async (): Promise<Channel> => {
    if (channel) return channel;
    // 显式心跳 30s（URL 参数 ?heartbeat=30 由 amqplib 解析）：
    // 被 kill -9 的 worker 不会发关闭帧，broker 要等心跳超时才把 unacked 退回 ready；
    // 默认窗口下新 worker 会长时间抢不到那条消息（kill 验收实测卡了 90s+）。
    const urlWithHeartbeat = url.includes('?') ? `${url}&heartbeat=30` : `${url}?heartbeat=30`;
    const gen = generation;
    const next = await amqp.connect(urlWithHeartbeat);
    if (gen !== generation) {
      // 连接期间上一层刚好断了（generation 变了）：这条连接已经过时，直接关掉重来。
      try {
        await next.close();
      } catch {
        /* 已经关了 */
      }
      throw new Error('连接建立期间发生了断线，重试');
    }
    model = next;
    watch('connection', model, gen);
    channel = await model.createChannel();
    watch('channel', channel, gen);
    return channel;
  };
  const assertQueuesOn = async (ch: Channel): Promise<void> => {
    for (const queue of [QUEUES.tasks, QUEUES.render, QUEUES.retry]) {
      await ch.assertQueue(queue, QUEUE_OPTIONS[queue as keyof typeof QUEUE_OPTIONS]);
    }
  };

  const publish = async (ch: Channel, queue: string, message: TaskMessage, headers?: Record<string, unknown>): Promise<void> => {
    ch.publish('', queue, Buffer.from(JSON.stringify(message)), {
      persistent: true,
      contentType: 'application/json',
      ...(headers ? { headers } : {}),
    });
  };

  return {
    async assertQueues() {
      await assertQueuesOn(await connect());
    },

    async consume({ onTask, onRender }) {
      // issue #101：重连时 consume 会被再次调用。先把上一次的消费者清掉，
      // 否则 consumers 数组里会堆着已失效的 channel，isConsuming() 会误判「还健康」。
      await this.cancelConsumers();
      const ch = await connect();
      const gen = generation;
      // video 走单独的 render 队列（prefetch=1，DESIGN §7 同时只渲染一个视频）。
      await ch.prefetch(opts.prefetchTasks);
      const tasksTag = await ch.consume(QUEUES.tasks, (msg) => void dispatch(ch, msg, onTask), { noAck: false });
      consumers.push({ ch, tag: tasksTag.consumerTag });

      // fcloud.render 单独用一个 channel，才能给两个队列设不同的 prefetch。
      renderChannel = await model!.createChannel();
      watch('render channel', renderChannel, gen);
      await renderChannel.prefetch(1);
      const renderTag = await renderChannel.consume(QUEUES.render, (msg) => void dispatch(renderChannel!, msg, onRender), {
        noAck: false,
      });
      consumers.push({ ch: renderChannel, tag: renderTag.consumerTag });
    },

    isConsuming() {
      // 只看本地状态（不发网络请求）：每 30 秒调一次也便宜。
      if (!model || !channel) return { ok: false, reason: '连接或主 channel 不存在' };
      if (!renderChannel) return { ok: false, reason: 'render channel 不存在' };
      // 两个 consumer 都必须登记着（cancel 之后 consumers 为空）
      if (consumers.length < 2) return { ok: false, reason: `只登记了 ${consumers.length} 个消费者` };
      // amqplib 的 Channel / ChannelModel 关闭后这些属性为 true
      if ((channel as unknown as { closed?: boolean }).closed) return { ok: false, reason: '主 channel 已关闭' };
      if ((renderChannel as unknown as { closed?: boolean }).closed) return { ok: false, reason: 'render channel 已关闭' };
      if ((model as unknown as { connection?: { closed?: boolean }; closed?: boolean }).closed === true) {
        return { ok: false, reason: 'connection 已关闭' };
      }
      return { ok: true };
    },

    async cancelConsumers() {
      // 每个 consumer 在自己的 channel 上 cancel（render 用的是另一个 channel）。
      for (const { ch, tag } of consumers) {
        try {
          await ch.cancel(tag);
        } catch {
          /* 连接已断时忽略 */
        }
      }
      consumers.length = 0;
    },

    async publishRetry(message, headers) {
      await publish(await connect(), QUEUES.retry, message, headers);
    },

    async publishTask(message) {
      await publish(await connect(), queueForType(message.type), message);
    },

    async queueDepth(queue) {
      const ch = await connect();
      const res = await ch.checkQueue(queue);
      return res.messageCount;
    },

    onDisconnect(handler) {
      disconnectHandlers.push(handler);
    },

    async close() {
      for (const ch of [channel, renderChannel]) {
        try {
          await ch?.close();
        } catch {
          /* 已关闭 */
        }
      }
      try {
        await model?.close();
      } catch {
        /* 已关闭 */
      }
      channel = null;
      renderChannel = null;
      model = null;
    },
  };
}

/**
 * 把一条消息交给 handler，并兜住 handler 自身抛出的错误。
 * 正常/失败的业务判定在 lifecycle 里做（它负责 ack / 重投 / 写终态），
 * 所以这里只在 handler 意外崩溃时 nack 让消息回到队列（不丢消息）。
 */
async function dispatch(ch: Channel, raw: ConsumeMessage | null, handler: (d: Delivery) => Promise<void>): Promise<void> {
  if (!raw) return;
  const message = parseTaskMessage(raw.content);
  if (!message) {
    // 毒消息：格式不对，直接 ack 丢掉，不然会无限重投。必须留日志：任务会一直停在 queued。
    console.warn(`[worker] 丢弃无法解析的任务消息（${raw.fields.routingKey}）：${raw.content.toString().slice(0, 200)}`);
    ch.ack(raw);
    return;
  }
  // ack 通过闭包交给 lifecycle：它负责在「业务状态落库之后」才调用。
  const delivery: Delivery = {
    message,
    raw,
    redelivered: raw.fields.redelivered === true,
    ack: () => ch.ack(raw),
    // 2026-12 事故：channel 关了就不该再 ack 这个 tag（见 Delivery.isChannelOpen 的说明）。
    isChannelOpen: () => !(ch as unknown as { closed?: boolean }).closed,
  };
  try {
    await handler(delivery);
  } catch {
    // lifecycle 已经处理过 ack；这里只兜「handler 完全崩了」的情况。
    try {
      ch.nack(raw, false, true);
    } catch {
      /* channel 已关 */
    }
  }
}

/** 按 CONTRACTS §3：attempt < MAX_TASK_ATTEMPTS 才重试，否则写 failed。 */
export function shouldRetry(attempt: number): boolean {
  return attempt < MAX_TASK_ATTEMPTS;
}
