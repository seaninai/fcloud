// issue #32 路径 2：视频任务。
// type=video 走 fcloud.render 队列、render profile 沙箱，产出 mp4 上传到 sites，Content-Type 是 video/mp4。
// 使用仓库的沙箱镜像（SANDBOX_TEST_IMAGE），脚本化 LLM 调用沙箱里的 ffmpeg 生成动态 MP4。
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { ulid } from 'ulid';
import { BUCKETS } from '@fcloud/shared';
import type { RowDataPacket } from 'mysql2/promise';
import { createLifecycle } from './lifecycle.js';
import { TEST_CAPACITY } from '../test-support/fakes.js';
import {
  setupHarness,
  insertTask,
  taskStatus,
  fakeDelivery,
  scriptedLLM,
  toolCall,
  type Harness,
} from './e2e-harness.js';

const runnable = process.env.QUEUE_INT_TEST === '1';

describe.runIf(runnable)('issue #32 / 视频任务（真 MySQL / Redis / S3 / Docker）', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await setupHarness();
  }, 60_000);
  afterAll(async () => {
    await h?.close();
  }, 60_000);

  const lifecycleFor = (llm: ReturnType<typeof scriptedLLM>) =>
    createLifecycle({
      db: h.db,
      redis: h.redis,
      store: h.store,
      driver: h.driver,
      queue: {
        assertQueues: async () => {},
        consume: async () => {},
        cancelConsumers: async () => {},
        publishRetry: async () => {},
        publishTask: async () => {},
        queueDepth: async () => 0,
        onDisconnect: () => {},
        isConsuming: () => ({ ok: true }),
        close: async () => {},
      },
      llm,
      filesBaseUrl: 'http://127.0.0.1:8088/p',
      capacity: TEST_CAPACITY,
      agent: { maxTurns: 10, maxTokens: 100_000, maxDurationMs: 0, contextWindow: 200_000, maxOutputTokens: 8192 },
    });

  it('type=video：动态 MP4 和抽帧封面一起上传到 sites', async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(h.conn, { taskId, prompt: '生成一段动态彩条视频', type: 'video' });

    const lc = lifecycleFor(
      scriptedLLM([
        () => ({
          content: '',
          toolCalls: [
            toolCall('v1', 'exec', {
              cmd: 'mkdir -p /workspace/dist && ffmpeg -hide_banner -loglevel error -nostdin -y -f lavfi -i testsrc2=size=160x90:duration=2 -c:v libx264 -threads 1 -pix_fmt yuv420p /workspace/dist/out.mp4',
            }),
          ],
          usage: { promptTokens: 80, completionTokens: 20 },
          finishReason: 'tool_calls',
        }),
        () => ({ content: '视频生成完成', toolCalls: [], usage: { promptTokens: 90, completionTokens: 10 }, finishReason: 'stop' }),
      ]),
    );

    const result = await lc.handle(fakeDelivery(taskId, 'video').delivery);
    const row = await taskStatus(h.conn, taskId);
    expect(
      result.outcome,
      `video outcome=${result.outcome} reason=${result.reason ?? '-'} status=${String(row?.status)} error=${String(row?.error ?? '-')}`,
    ).toBe('done');
    // 产物 URL 指向 mp4 本身（目录 URL 在线上是 404，播放器放不出来）
    expect(result.url).toMatch(/\/out\.mp4$/);

    // artifacts 里有 video 类型的 mp4，Content-Type 必须是 video/mp4
    const [arts] = await h.conn.query<RowDataPacket[]>(
      'SELECT kind, bucket, object_key, content_type FROM artifacts WHERE task_id = ?',
      [taskId],
    );
    const mp4Art = arts.find((a) => String(a.object_key).endsWith('.mp4'));
    expect(mp4Art, 'mp4 应出现在 artifacts 里').toBeDefined();
    expect(String(mp4Art!.content_type)).toBe('video/mp4');
    expect(String(mp4Art!.kind)).toBe('video');
    expect(arts).toContainEqual(expect.objectContaining({ object_key: `${taskId}/poster.jpg`, content_type: 'image/jpeg' }));

    // 验证上传后的二进制签名。
    const uploaded = await h.store.get({ bucket: BUCKETS.sites, objectKey: `${taskId}/out.mp4` });
    expect(uploaded, 'mp4 应上传到 sites').not.toBeNull();
    expect(uploaded!.byteLength).toBeGreaterThan(1_000);
    // mp4 魔数：前 8 字节里有 ftyp
    expect(Buffer.from(uploaded!.slice(0, 12)).toString('hex')).toContain('66747970');
    const poster = await h.store.get({ bucket: BUCKETS.sites, objectKey: `${taskId}/poster.jpg` });
    expect(poster, '封面应上传到 sites').not.toBeNull();
    expect(Buffer.from(poster!.subarray(0, 3))).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
  }, 240_000);

  it('视频任务用 render profile（容器内存 1536m，不是 build 的 512m）', async () => {
    const taskId = ulid().toLowerCase();
    await insertTask(h.conn, { taskId, prompt: '生成视频', type: 'video' });

    // 直接建沙箱，验证 profile → 容器内存限额的映射
    const sandbox = await h.driver.create({ taskId, profile: 'render' });
    try {
      const res = await sandbox.exec('cat /sys/fs/cgroup/memory.max 2>/dev/null || cat /sys/fs/cgroup/memory/memory.limit_in_bytes');
      const limit = Number(res.stdout.trim());
      expect(limit).toBeGreaterThan(0);
      // render profile = 1536m；留一点余量判断（不是 build 的 512m）
      expect(limit).toBeGreaterThan(1400 * 1024 * 1024);
      expect(limit).toBeLessThanOrEqual(1600 * 1024 * 1024);
    } finally {
      await sandbox.destroy();
    }
  }, 120_000);
});
