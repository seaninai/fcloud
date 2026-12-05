// 心跳文件（issue #101 第 3 条）：livenessProbe 读它判断消费者是否健康。
import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isHealthFileFresh, removeHealthFile, touchHealthFile } from './health.js';

describe('心跳文件（#101）', () => {
  it('touch 会创建文件并写入时间戳', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fcloud-health-'));
    const path = join(dir, 'worker-healthy');
    try {
      expect(await touchHealthFile(path)).toBe(true);
      const body = await readFile(path, 'utf8');
      expect(Number(body)).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('重复 touch 会刷新 mtime（探针靠年龄判断）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fcloud-health-'));
    const path = join(dir, 'worker-healthy');
    try {
      await touchHealthFile(path);
      const first = (await stat(path)).mtimeMs;
      await new Promise((r) => setTimeout(r, 20));
      await touchHealthFile(path);
      const second = (await stat(path)).mtimeMs;
      expect(second).toBeGreaterThanOrEqual(first);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('写不进去时返回 false 而不是抛错（磁盘满不该让 worker 崩）', async () => {
    // 往一个不存在的深层目录写：ENOENT
    expect(await touchHealthFile(join(tmpdir(), 'no-such-dir-fcloud', 'x', 'worker-healthy'))).toBe(false);
  });

  it('remove 删掉文件；对不存在的文件也不抛错', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fcloud-health-'));
    const path = join(dir, 'worker-healthy');
    try {
      await touchHealthFile(path);
      await removeHealthFile(path);
      await expect(stat(path)).rejects.toThrow();
      // 再删一次（文件已经没了）不该抛
      await expect(removeHealthFile(path)).resolves.toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('新鲜度判断：90 秒内算新鲜，超过算不健康（与 k8s 探针脚本同口径）', () => {
    const now = Date.now();
    expect(isHealthFileFresh(now, now)).toBe(true);
    expect(isHealthFileFresh(now - 89_999, now)).toBe(true);
    expect(isHealthFileFresh(now - 90_000, now)).toBe(true);
    expect(isHealthFileFresh(now - 90_001, now)).toBe(false);
  });

  it('默认阈值是 90 秒（自检 30s × 3 次失败）', () => {
    const now = Date.now();
    expect(isHealthFileFresh(now - 89_000, now)).toBe(true);
    expect(isHealthFileFresh(now - 91_000, now)).toBe(false);
  });
});
