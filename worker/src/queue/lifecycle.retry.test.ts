// 重试次数（issue #20）的单元测试：attempt 语义按 CONTRACTS §3 算「这是第几次执行」，从 1 开始。
// 全部用内存假实现（db / redis / store / driver / queue），不碰 MySQL / RabbitMQ / Docker，CI 里跑。
import { describe, expect, it, vi } from 'vitest';
import { SandboxCapacityError, type Sandbox, type SandboxCreateOptions, type SandboxProfile } from '@fcloud/shared';
import type { Db, TaskRow } from '../db/mysql.js';
import type { RedisClient } from '../db/redis.js';
import type { ObjectStore } from '../storage/s3.js';
import type { Delivery, QueueClient } from './rabbit.js';
import { createLifecycle, type LifecycleDeps } from './lifecycle.js';
import { CAPACITY_WAITING_TEXT } from './capacity.js';
import { TEST_CAPACITY } from '../test-support/fakes.js';
import { shouldRetry } from './rabbit.js';
import type { LLMClient } from '../llm/types.js';
import { SandboxReadyTimeoutError } from '../sandbox/errors.js';
import { READY_TIMEOUT_TEXT } from '../verify/report.js';

const makeTask = (over: Partial<TaskRow> = {}): TaskRow => ({
  id: 'task-1',
  conversationId: 'conv-1',
  userId: 1,
  type: 'site',
  status: 'queued',
  prompt: '做一个番茄钟网页',
  url: null,
  error: null,
  handoff: null,
  attempt: 1,
  tokensIn: 0,
  tokensOut: 0,
  ...over,
});

interface DbCalls {
  requeue: number;
  finished: Array<{ status: string; error?: string | null }>;
  messages: Array<Parameters<Db['insertMessage']>[0]>;
  artifacts: Array<Parameters<Db['insertArtifact']>[0]>;
  /** markRunning 收到的 attempt（issue #26：worker 要把当前 attempt 写回库里）。 */
  runningAttempts: Array<number | undefined>;
}

function fakeDb(row: TaskRow): { db: Db; calls: DbCalls } {
  const calls: DbCalls = { requeue: 0, finished: [], messages: [], artifacts: [], runningAttempts: [] };
  const db = {
    async getTask() {
      return row;
    },
    async isTerminal() {
      return false;
    },
    async markRunning(_taskId: string, opts?: { attempt?: number }) {
      calls.runningAttempts.push(opts?.attempt);
      return true;
    },
    async markVerifying() {},
    async requeueTask() {
      calls.requeue += 1;
    },
    async finishTask(opts: { status: string; error?: string | null }) {
      calls.finished.push({ status: opts.status, error: opts.error ?? null });
    },
    async getHistory() {
      return [];
    },
    async insertMessage(message: Parameters<Db['insertMessage']>[0]) { calls.messages.push(message); },
    async insertArtifact(artifact: Parameters<Db['insertArtifact']>[0]) { calls.artifacts.push(artifact); },
    async touchConversation() {},
    async ping() {},
    async close() {},
  } as unknown as Db;
  return { db, calls };
}

function fakeRedis(): { redis: RedisClient; events: Array<{ kind: string; data: unknown }> } {
  const events: Array<{ kind: string; data: unknown }> = [];
  const redis = {
    async publishProgress(e: { kind: string; data: unknown }) {
      events.push({ kind: e.kind, data: e.data });
    },
    async isCanceled() {
      return false;
    },
    async setCanceled() {},
    async decrRunning() {},
    async addTokens() {
      return 0;
    },
    async getTokens() {
      return 0;
    },
    async ping() {},
    async close() {},
  } as unknown as RedisClient;
  return { redis, events };
}

const fakeStore: ObjectStore = {
  async uploadDir() {
    return [];
  },
  async get() {
    return null;
  },
  async put() {},
  async uploadSourceArchive() {
    return { key: 'src/conv-1.tar.gz', size: 1 };
  },
  async restoreSourceArchive() {
    return false;
  },
  close() {},
};

function fakeSandbox(): Sandbox & { destroyed: number } {
  const sandbox = {
    id: 'sbx-1',
    destroyed: 0,
    async exec() {
      return { exitCode: 0, stdout: '', stderr: '', durationMs: 0 };
    },
    async writeFile() {},
    async readFile() {
      return new Uint8Array();
    },
    async putArchive() {},
    async getArchive() {
      return new Uint8Array();
    },
    async destroy() {
      sandbox.destroyed += 1;
    },
  } as unknown as Sandbox & { destroyed: number };
  return sandbox;
}

/** 永远抛错的 LLM：把任务一路打到重试上限。 */
const failingLLM: LLMClient = {
  async complete() {
    throw new Error('模拟 LLM 网关 502');
  },
};

function makeDelivery(attempt: number, type: TaskRow['type'] = 'site'): { delivery: Delivery; acks: () => number } {
  let acked = 0;
  return {
    delivery: {
      message: { v: 1, taskId: 'task-1', type, attempt },
      raw: {} as Delivery['raw'],
      redelivered: false,
      ack: () => {
        acked += 1;
      },
    },
    acks: () => acked,
  };
}

function setup(opts: {
  attempt?: number;
  capacity?: boolean;
  /** issue #109：等待上限（0 = 立刻放弃，用来测「等满上限」的分支）。 */
  capacityMaxWaitMs?: number;
  createError?: Error;
  type?: TaskRow['type'];
  sandbox?: ReturnType<typeof fakeSandbox>;
  store?: ObjectStore;
  llm?: LLMClient;
} = {}) {
  const row = makeTask({ attempt: opts.attempt ?? 1, type: opts.type ?? 'site' });
  const { db, calls } = fakeDb(row);
  const { redis, events } = fakeRedis();
  const published: Array<Record<string, unknown>> = [];
  const queue = {
    async assertQueues() {},
    async consume() {},
    async cancelConsumers() {},
    async publishRetry(message: Record<string, unknown>) {
      published.push(message);
    },
    async publishTask() {},
    async queueDepth() {
      return 0;
    },
    onDisconnect() {},
    async close() {},
  } as unknown as QueueClient;
  const sandbox = opts.sandbox ?? fakeSandbox();
  const createSandbox = vi.fn(async (options: SandboxCreateOptions) => {
    if (opts.capacity) throw new SandboxCapacityError('容器数已达上限');
    if (opts.createError) throw opts.createError;
    // 慢启动提示（issue #66）：驱动通过 onProgress 报，lifecycle 转成 step 事件
    options.onProgress?.('首次准备运行环境，正在下载沙箱镜像…');
    return sandbox;
  });
  const deps: LifecycleDeps = {
    db,
    redis,
    store: opts.store ?? fakeStore,
    driver: { create: createSandbox },
    queue,
    llm: opts.llm ?? failingLLM,
    filesBaseUrl: 'http://127.0.0.1:8088/p',
    capacity: opts.capacityMaxWaitMs === undefined
      ? TEST_CAPACITY
      : { ...TEST_CAPACITY, maxWaitMs: opts.capacityMaxWaitMs },
    agent: { maxTurns: 10, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
  };
  return { lifecycle: createLifecycle(deps), dbCalls: calls, published, events, sandbox, createSandbox };
}

describe('shouldRetry（CONTRACTS §3：attempt < 3 才重试）', () => {
  it('第 1、2 次失败要重试，第 3 次不重试', () => {
    expect(shouldRetry(1)).toBe(true);
    expect(shouldRetry(2)).toBe(true);
    expect(shouldRetry(3)).toBe(false);
  });
});

describe('任务沙箱规格（issue #110）', () => {
  it.each<[TaskRow['type'], SandboxProfile]>([
    ['docx', 'office'],
    ['xlsx', 'office'],
    ['video', 'render'],
    ['site', 'build'],
    // slides 要跑 LibreOffice Impress 转 PDF，使用 office 规格（2026-12）
    ['slides', 'office'],
    ['review', 'build'],
  ])('%s 创建 %s 沙箱', async (type, profile) => {
    // capacity: true 让 create 抛 SandboxCapacityError（只关心 profile，不必真跑 agent）；
    // issue #109：容量不足现在会原地等，所以上限设 0 —— 立刻退回 retry，不真的等。
    const { lifecycle, createSandbox } = setup({ type, capacity: true, capacityMaxWaitMs: 0 });
    const { delivery } = makeDelivery(1, type);
    await lifecycle.handle(delivery);

    expect(createSandbox).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId: 'task-1', profile }));
  });
});

describe('Office 预览发布（issue #68）', () => {
  it.each(['成功', '导出异常', '上传异常'])('%s时保留下载地址，只发布成功上传的预览', async (outcome) => {
    const file = '周报.docx';
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0isAAAAASUVORK5CYII=', 'base64');
    const type = 'docx';
    const sandbox = fakeSandbox();
    sandbox.exec = vi.fn(async (command, opts) => {
      const script = opts?.env?.FCLOUD_SCRIPT;
      if (outcome === '导出异常' && script?.endsWith('/render.sh')) throw new Error('模拟沙箱中断');
      const stdout = script?.endsWith('/.fcloud-docx-probe.sh') ? '{"paragraphs":2,"tables":0}'
        : command.includes('find . -type f') ? file : '';
      return { exitCode: 0, stdout, stderr: '', durationMs: 0 };
    });
    sandbox.readFile = vi.fn(async () => png);
    const store: ObjectStore = {
      ...fakeStore,
      async uploadDir() {
        return [{ key: `task-1/${file}`, size: 12, contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }];
      },
      put: vi.fn(async () => {
        if (outcome === '上传异常') throw new Error('模拟预览图上传失败');
      }),
    };
    const llm: LLMClient = {
      async complete() {
        return { content: '已生成周报', finishReason: 'stop', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
      },
    };
    const { lifecycle, dbCalls, published } = setup({ type, sandbox, store, llm });
    const d = makeDelivery(1, type);
    const result = await lifecycle.handle(d.delivery);

    expect(result).toEqual({ outcome: 'done', url: `http://127.0.0.1:8088/p/task-1/${encodeURIComponent(file)}` });
    const message = dbCalls.messages[0]?.content;
    expect(message).toMatchObject({ status: 'done', url: result.url });
    expect(dbCalls.artifacts).toContainEqual(expect.objectContaining({ kind: type, objectKey: `task-1/${file}` }));
    const previewKey = 'task-1/__checks/preview.png';
    if (outcome === '导出异常') expect(store.put).not.toHaveBeenCalled();
    else expect(store.put).toHaveBeenCalledWith({ bucket: 'sites', objectKey: previewKey, body: png, contentType: 'image/png' });
    if (outcome === '成功') {
      expect(message).toHaveProperty('screenshots', [`http://127.0.0.1:8088/p/${previewKey}`]);
      expect(dbCalls.artifacts).toContainEqual(expect.objectContaining({ kind: 'screenshot', objectKey: previewKey }));
    } else {
      expect(message).not.toHaveProperty('screenshots');
      expect(dbCalls.artifacts).not.toContainEqual(expect.objectContaining({ kind: 'screenshot' }));
    }
    expect(published).toHaveLength(0);
    expect(d.acks()).toBe(1);
  });
});

describe('多文件交付（3.12）', () => {
  it('dist 里 3 个 docx：逐个验收、各自预览、files 列全 + zip，task.url 仍是第一个', async () => {
    const names = ['实验二_预习报告.docx', '实验一_预习报告.docx', '实验三_预习报告.docx'];
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0isAAAAASUVORK5CYII=', 'base64');
    const sandbox = fakeSandbox();
    const probed: string[] = [];
    sandbox.exec = vi.fn(async (command, opts) => {
      const script = opts?.env?.FCLOUD_SCRIPT;
      if (script?.endsWith('/.fcloud-docx-probe.sh')) probed.push(String(opts?.env?.FCLOUD_DOC));
      const stdout = script?.endsWith('/.fcloud-docx-probe.sh') ? '{"paragraphs":2,"tables":0}'
        : command.includes('find . -type f') ? names.join('\n') : '';
      return { exitCode: 0, stdout, stderr: '', durationMs: 0 };
    });
    sandbox.readFile = vi.fn(async () => png);
    const store: ObjectStore = {
      ...fakeStore,
      async uploadDir() {
        return names.map((n) => ({ key: `task-1/${n}`, size: 12, contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }));
      },
      put: vi.fn(async () => {}),
    };
    const llm: LLMClient = {
      async complete() {
        return { content: '已生成 3 份', finishReason: 'stop', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
      },
    };
    const { lifecycle, dbCalls } = setup({ type: 'docx', sandbox, store, llm });
    const result = await lifecycle.handle(makeDelivery(1, 'docx').delivery);

    const base = 'http://127.0.0.1:8088/p/task-1';
    expect(result).toEqual({ outcome: 'done', url: `${base}/${encodeURIComponent('实验一_预习报告.docx')}` });
    expect(probed).toHaveLength(3);
    const content = dbCalls.messages[0]?.content as { files?: Array<{ kind: string; name: string; preview?: string }>; checks?: Array<{ detail?: string }>; screenshots?: string[] };
    expect(content.files?.map((f) => [f.kind, f.name])).toEqual([
      ['docx', '实验一_预习报告.docx'], ['docx', '实验二_预习报告.docx'], ['docx', '实验三_预习报告.docx'], ['zip', 'all-files.zip'],
    ]);
    expect(content.files?.slice(0, 3).map((f) => f.preview)).toEqual([
      `${base}/__checks/preview.png`, `${base}/__checks/preview-2.png`, `${base}/__checks/preview-3.png`,
    ]);
    expect(content.screenshots).toHaveLength(3);
    expect(content.checks?.some((c) => c.detail?.startsWith('实验三_预习报告.docx：'))).toBe(true);
    for (const n of names) expect(dbCalls.artifacts).toContainEqual(expect.objectContaining({ kind: 'docx', objectKey: `task-1/${n}` }));
    expect(store.put).toHaveBeenCalledWith(expect.objectContaining({ objectKey: 'task-1/__checks/all-files.zip', contentType: 'application/zip' }));
  });
});

describe('slides 交付链路（2026-12）', () => {
  it('done 后 task.url 指向 .pptx，task_result.files 同时有 pptx/pdf，artifacts 记录正确 kind', async () => {
    const pptx = '季度复盘.pptx';
    const pdf = '季度复盘.pdf';
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0isAAAAASUVORK5CYII=',
      'base64',
    );
    const pgm = (() => {
      const header = Buffer.from('P5\n100 50\n255\n', 'ascii');
      const pixels = new Uint8Array(100 * 50).fill(255);
      for (let y = 10; y < 20; y += 1) for (let x = 10; x < 90; x += 1) pixels[y * 100 + x] = 0;
      return Buffer.concat([header, Buffer.from(pixels)]);
    })();

    const sandbox = fakeSandbox();
    sandbox.exec = vi.fn(async (command: string) => {
      let stdout = '';
      if (command.includes('find . -type f')) stdout = `${pdf}\n${pptx}\n`;
      else if (command.includes('unzip -p') && command.includes('presentation.xml')) {
        stdout = '<p:sldIdLst><p:sldId id="1"/><p:sldId id="2"/></p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/>';
      } else if (command.includes('unzip -p') && command.includes('slide1.xml')) {
        stdout = '<a:rPr typeface="Noto Sans CJK SC"/>';
      } else if (command.includes('LC_ALL=C pdfinfo')) stdout = 'Pages: 2';
      else if (command.includes('pdftotext')) stdout = '封面\f第二页';
      else if (command.includes('LC_ALL=C pdffonts')) {
        stdout = 'name                                 type              encoding         emb sub uni object ID\n'
          + '------------------------------------ ----------------- ---------------- --- --- --- ---------\n'
          + 'NotoSansCJKsc-Regular                CID TrueType      Identity-H       yes yes yes      4  0';
      }
      return { exitCode: 0, stdout, stderr: '', durationMs: 0 };
    });
    sandbox.readFile = vi.fn(async (path: string) =>
      path.endsWith('.png') ? new Uint8Array(png) : path.endsWith('.pgm') ? new Uint8Array(pgm) : new Uint8Array());

    const store: ObjectStore = {
      ...fakeStore,
      async uploadDir() {
        return [
          { key: `task-1/${pdf}`, size: 10, contentType: 'application/pdf' },
          {
            key: `task-1/${pptx}`,
            size: 20,
            contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          },
        ];
      },
    };
    const llm: LLMClient = {
      async complete() {
        return { content: '已完成演示文稿', finishReason: 'stop', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
      },
    };
    const { lifecycle, dbCalls, published } = setup({ type: 'slides', sandbox, store, llm });
    const d = makeDelivery(1, 'slides');
    const result = await lifecycle.handle(d.delivery);

    const pptxUrl = `http://127.0.0.1:8088/p/task-1/${encodeURIComponent(pptx)}`;
    expect(result).toEqual({ outcome: 'done', url: pptxUrl });
    const message = dbCalls.messages[0]?.content as {
      files?: Array<{ kind: string; name: string; url: string }>;
    };
    expect(message.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'pptx', name: pptx, url: pptxUrl }),
      expect.objectContaining({ kind: 'pdf', name: pdf }),
    ]));
    expect(dbCalls.artifacts).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'pptx', objectKey: `task-1/${pptx}` }),
      expect.objectContaining({ kind: 'pdf', objectKey: `task-1/${pdf}` }),
      expect.objectContaining({ kind: 'screenshot', objectKey: 'task-1/__checks/preview.png' }),
    ]));
    expect(published).toHaveLength(0);
    expect(d.acks()).toBe(1);
  });
});

describe('失败重试：attempt 按「第几次执行」算（issue #20）', () => {
  it('attempt=1 失败 → 发 attempt=2 到 retry，任务回到 queued', async () => {
    const { lifecycle, dbCalls, published, events } = setup({ attempt: 1 });
    const d = makeDelivery(1);

    const result = await lifecycle.handle(d.delivery);

    expect(result.outcome).toBe('retry');
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ taskId: 'task-1', attempt: 2 });
    expect(dbCalls.requeue).toBe(1);
    expect(dbCalls.finished).toHaveLength(0);
    expect(d.acks()).toBe(1);
    const errEvent = events.find((e) => e.kind === 'error');
    expect((errEvent?.data as { message: string }).message).toContain('第 1 次执行失败，将以第 2 次重试');
  });

  it('attempt=2 失败 → 发 attempt=3 到 retry（这是最后一次重试）', async () => {
    const { lifecycle, dbCalls, published } = setup({ attempt: 2 });
    const d = makeDelivery(2);

    const result = await lifecycle.handle(d.delivery);

    expect(result.outcome).toBe('retry');
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ taskId: 'task-1', attempt: 3 });
    expect(dbCalls.requeue).toBe(1);
    expect(dbCalls.finished).toHaveLength(0);
  });

  it('attempt=3 失败 → 写 failed，不再投 retry', async () => {
    const { lifecycle, dbCalls, published, events } = setup({ attempt: 3 });
    const d = makeDelivery(3);

    const result = await lifecycle.handle(d.delivery);

    expect(result.outcome).toBe('failed');
    expect(published).toHaveLength(0);
    expect(dbCalls.requeue).toBe(0);
    expect(dbCalls.finished).toEqual([{ status: 'failed', error: '模拟 LLM 网关 502' }]);
    expect(d.acks()).toBe(1);
    const doneEvent = events.find((e) => e.kind === 'done');
    expect(doneEvent?.data).toMatchObject({ status: 'failed', url: null });
  });

  it('同一任务连续失败：共执行 3 次（attempt 1 → 2 → 3），第 3 次才 failed', async () => {
    const { lifecycle, dbCalls, published } = setup({ attempt: 1 });
    const attempts: number[] = [];

    for (const attempt of [1, 2, 3]) {
      const d = makeDelivery(attempt);
      attempts.push(attempt);
      const result = await lifecycle.handle(d.delivery);
      if (attempt < 3) expect(result.outcome).toBe('retry');
      else expect(result.outcome).toBe('failed');
    }

    expect(attempts).toEqual([1, 2, 3]);
    expect(published).toHaveLength(2); // 1→2、2→3，第 3 次不再投
    expect(published.map((m) => m.attempt)).toEqual([2, 3]);
    expect(dbCalls.finished).toEqual([{ status: 'failed', error: '模拟 LLM 网关 502' }]);
  });

  it('沙箱容量不足且等满上限：attempt 保持不变发回 retry，任务保持 queued（issue #109）', async () => {
    // 容量不足时先原地等（5s→30s，默认 30 分钟）。这里把上限设成 0，直接测「放弃」分支：
    // 只有等满上限才退回 retry 队列（老行为），否则消息一直留在 worker 手里、位置不丢。
    const { lifecycle, dbCalls, published, sandbox, events } = setup({
      attempt: 2,
      capacity: true,
      capacityMaxWaitMs: 0,
    });
    const d = makeDelivery(2);

    const result = await lifecycle.handle(d.delivery);

    expect(result.outcome).toBe('retry');
    expect(result.reason).toBe('capacity');
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ taskId: 'task-1', attempt: 2 }); // 不 +1
    expect(dbCalls.requeue).toBeGreaterThan(0); // 回到 queued
    expect(dbCalls.finished).toHaveLength(0);
    expect(sandbox.destroyed).toBe(0); // 没创建成功，也就不用销毁
    // 等待期间给用户一条能看懂的进度（issue #109 第 1 条）
    expect(events.some((e) => e.kind === 'step' && (e.data as { title?: string }).title === CAPACITY_WAITING_TEXT)).toBe(true);
  });
});

describe('开始处理时把 attempt 写回库里（issue #26）', () => {
  it('每条消息开始处理时都带上消息里的 attempt', async () => {
    const { lifecycle, dbCalls } = setup({ attempt: 1 });
    const d1 = makeDelivery(1);

    await lifecycle.handle(d1.delivery);

    expect(dbCalls.runningAttempts).toEqual([1]);
  });

  it('重试链上写回的是当次 attempt（1 → 2 → 3），不是固定值', async () => {
    const { lifecycle, dbCalls } = setup({ attempt: 1 });

    for (const attempt of [1, 2, 3]) {
      await lifecycle.handle(makeDelivery(attempt).delivery);
    }

    expect(dbCalls.runningAttempts).toEqual([1, 2, 3]);
  });
});

describe('慢启动提示与「运行环境准备超时」文案（issue #66）', () => {
  it('驱动报的慢启动提示变成 step 事件（不是第二次 status running——那会被前端当成重试）', async () => {
    const { lifecycle, events } = setup({ attempt: 3 });
    await lifecycle.handle(makeDelivery(3).delivery);

    const steps = events.filter((e) => e.kind === 'step').map((e) => (e.data as { title: string }).title);
    expect(steps).toContain('首次准备运行环境，正在下载沙箱镜像…');
    // running 状态只发一次（建沙箱前那条），提示不能伪装成状态变化
    const runningStatuses = events.filter((e) => e.kind === 'status' && (e.data as { status: string }).status === 'running');
    expect(runningStatuses).toHaveLength(1);
  });

  it('等就绪超时：用户看到「运行环境准备超时，请稍后重试」，原始原因只进 log', async () => {
    const raw = '沙箱 120 秒内未就绪（Pending/ContainerCreating，共等待 120s，拉镜像=false）';
    const { lifecycle, dbCalls, events } = setup({ attempt: 3, createError: new SandboxReadyTimeoutError(raw) });
    const d = makeDelivery(3);

    const result = await lifecycle.handle(d.delivery);

    expect(result.outcome).toBe('failed');
    // 落库 / 给用户的是人话，不含 Pod 相位这种运维词
    expect(dbCalls.finished).toEqual([{ status: 'failed', error: READY_TIMEOUT_TEXT }]);
    expect(READY_TIMEOUT_TEXT).toBe('运行环境准备超时，请稍后重试');
    const errorEvent = events.find((e) => e.kind === 'error');
    expect((errorEvent?.data as { message: string }).message).toContain('运行环境准备超时');
    expect((errorEvent?.data as { message: string }).message).not.toContain('ContainerCreating');
    // 原始原因在 log 事件里（管理后台能看到）
    const logs = events.filter((e) => e.kind === 'log').map((e) => (e.data as { text: string }).text);
    expect(logs.join('\n')).toContain('ContainerCreating');
    expect(d.acks()).toBe(1);
  });

  it('等就绪超时也按 CONTRACTS §3 重试：attempt=1 时是 retry 而不是 failed', async () => {
    const { lifecycle, dbCalls, published, events } = setup({
      attempt: 1,
      createError: new SandboxReadyTimeoutError('沙箱 120 秒内未就绪（Pending）'),
    });
    const result = await lifecycle.handle(makeDelivery(1).delivery);

    expect(result.outcome).toBe('retry');
    expect(published[0]).toMatchObject({ attempt: 2 });
    expect(dbCalls.requeue).toBe(1);
    const errorEvent = events.find((e) => e.kind === 'error');
    expect((errorEvent?.data as { message: string }).message).toContain('运行环境准备超时，请稍后重试');
  });
});
