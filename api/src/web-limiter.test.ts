import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WEB_MAX_ACTIVE,
  WEB_MAX_QUEUE,
  WEB_QUEUE_WAIT_MS,
  WebBusyError,
  resetWebLimiterForTests,
  withWebSlot,
} from './web-limiter.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  resetWebLimiterForTests();
  vi.useRealTimers();
});

describe('chat web limiter', () => {
  it('保留 4 个活动名额与 8 个队列名额；取消 waiter 后队列空间可复用', async () => {
    expect(WEB_MAX_ACTIVE).toBe(4);
    expect(WEB_MAX_QUEUE).toBe(8);
    const activeGates = Array.from({ length: WEB_MAX_ACTIVE }, () => deferred());
    const active = activeGates.map((gate) => withWebSlot(() => gate.promise));
    await flushMicrotasks();

    const controllers = Array.from({ length: WEB_MAX_QUEUE }, () => new AbortController());
    const queued = controllers.map((controller) =>
      withWebSlot(async () => undefined, controller.signal).then(
        () => null,
        (error: unknown) => error,
      ),
    );
    await flushMicrotasks();
    await expect(withWebSlot(async () => undefined)).rejects.toBeInstanceOf(WebBusyError);

    for (const controller of controllers) controller.abort();
    const canceled = await Promise.all(queued);
    expect(canceled.every((error) => error instanceof WebBusyError)).toBe(true);

    let replacementStarts = 0;
    const replacement = Array.from({ length: WEB_MAX_QUEUE }, () =>
      withWebSlot(async () => { replacementStarts += 1; }),
    );
    await flushMicrotasks();
    await expect(withWebSlot(async () => undefined)).rejects.toBeInstanceOf(WebBusyError);

    for (const gate of activeGates) gate.resolve();
    await Promise.all([...active, ...replacement]);
    expect(replacementStarts).toBe(WEB_MAX_QUEUE);
  });

  it('队列超时移除 waiter 和 abort listener，之后可以继续排满 8 个位置', async () => {
    vi.useFakeTimers();
    expect(WEB_QUEUE_WAIT_MS).toBe(8_000);
    const activeGates = Array.from({ length: WEB_MAX_ACTIVE }, () => deferred());
    const active = activeGates.map((gate) => withWebSlot(() => gate.promise));
    await flushMicrotasks();

    const controllers = Array.from({ length: WEB_MAX_QUEUE }, () => new AbortController());
    const removeSpies = controllers.map((controller) => vi.spyOn(controller.signal, 'removeEventListener'));
    const queued = controllers.map((controller) =>
      withWebSlot(async () => undefined, controller.signal).then(
        () => null,
        (error: unknown) => error,
      ),
    );
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(WEB_QUEUE_WAIT_MS + 1);
    const timedOut = await Promise.all(queued);
    expect(timedOut.every((error) => error instanceof WebBusyError)).toBe(true);
    for (const spy of removeSpies) expect(spy).toHaveBeenCalledWith('abort', expect.any(Function));

    let replacementStarts = 0;
    const replacement = Array.from({ length: WEB_MAX_QUEUE }, () =>
      withWebSlot(async () => { replacementStarts += 1; }),
    );
    await flushMicrotasks();
    await expect(withWebSlot(async () => undefined)).rejects.toBeInstanceOf(WebBusyError);

    for (const gate of activeGates) gate.resolve();
    await Promise.all([...active, ...replacement]);
    expect(replacementStarts).toBe(WEB_MAX_QUEUE);
  });
});
