// issue #24：S3 时钟偏差重试。本地 Docker Desktop 的 VM 时钟比宿主机快约 460 分钟，
// RustFS 对每个新 client 的首次请求回 403 RequestTimeTooSkewed（实测 100%），
// SDK 校正后同一 client 第二次起正常。这层重试只吃这个错误码，别的错误必须立刻抛出。
// 不碰网络，CI 里跑。
import { describe, expect, it } from 'vitest';
import { isClockSkewError, retryOnClockSkew } from './s3.js';

const clockSkewError = (): Error =>
  Object.assign(new Error('request time is too far from server time'), {
    name: 'RequestTimeTooSkewed',
    $metadata: { httpStatusCode: 403 },
  });

describe('isClockSkewError', () => {
  it('认 RequestTimeTooSkewed / RequestInTheFuture，其余一律不认', () => {
    expect(isClockSkewError(clockSkewError())).toBe(true);
    expect(isClockSkewError(Object.assign(new Error('x'), { name: 'RequestInTheFuture' }))).toBe(true);
    expect(isClockSkewError(Object.assign(new Error('x'), { name: 'NoSuchKey' }))).toBe(false);
    expect(isClockSkewError(Object.assign(new Error('x'), { name: 'AccessDenied' }))).toBe(false);
    expect(isClockSkewError(new Error('boom'))).toBe(false);
    expect(isClockSkewError(null)).toBe(false);
  });
});

describe('retryOnClockSkew', () => {
  it('首次就成功：不多调一次', async () => {
    let calls = 0;
    const result = await retryOnClockSkew(async () => {
      calls += 1;
      return 'ok';
    }, { delayMs: 1 });

    expect(result).toBe('ok');
    expect(calls).toBe(1);
  });

  it('第一次时钟偏差、第二次成功：这正是本地新 client 的真实形态', async () => {
    let calls = 0;
    const result = await retryOnClockSkew(async () => {
      calls += 1;
      if (calls === 1) throw clockSkewError();
      return 'ok';
    }, { delayMs: 1 });

    expect(result).toBe('ok');
    expect(calls).toBe(2); // 只重试一次，不会无限重试
  });

  it('不是时钟错误时立刻抛出，不重试', async () => {
    let calls = 0;
    await expect(
      retryOnClockSkew(async () => {
        calls += 1;
        throw Object.assign(new Error('密钥不存在'), { name: 'NoSuchKey' });
      }, { delayMs: 1 }),
    ).rejects.toThrow('密钥不存在');

    expect(calls).toBe(1); // 关键：别的错误不能被当成时钟偏差吞掉重试
  });

  it('一直时钟偏差：到次数后抛最后一个错误（不无限循环）', async () => {
    let calls = 0;
    await expect(
      retryOnClockSkew(async () => {
        calls += 1;
        throw clockSkewError();
      }, { attempts: 3, delayMs: 1 }),
    ).rejects.toThrow('request time is too far from server time');

    expect(calls).toBe(3);
  });
});
