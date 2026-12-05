import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildApp } from './app.js';

function testApp(checks = { mysql: vi.fn(async () => {}), redis: vi.fn(async () => {}), rabbitmq: vi.fn(async () => {}) }) {
  const app = buildApp(checks);
  onTestFinished(() => app.close());
  return app;
}

describe('API error responses', () => {
  it('formats route-not-found responses', async () => {
    const response = await testApp().inject('/missing');
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Not Found' } });
  });

  it('formats errors from Fastify request validation', async () => {
    const app = testApp();
    app.post('/validation', {
      schema: { body: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } },
    }, async () => ({ ok: true }));

    const response = await app.inject({ method: 'POST', url: '/validation', payload: {} });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: { code: 'BAD_REQUEST', message: 'Bad Request' } });
  });

  it('formats malformed URI responses without echoing the request path', async () => {
    const app = testApp();
    app.get('/validation/:name', async () => ({ ok: true }));

    const response = await app.inject('/validation/sensitive-test-marker%ZZ');
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: { code: 'BAD_REQUEST', message: 'Bad Request' } });
  });

  it('omits the original error text on unexpected failures', async () => {
    const app = testApp();
    app.get('/failure', async () => { throw new Error('sensitive-test-marker'); });

    const response = await app.inject('/failure');
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal Server Error' } });
  });
});

describe('API health probes', () => {
  it('keeps liveness independent of all dependencies and clears readiness after recovery', async () => {
    const mysql = vi.fn(async () => {});
    const redis = vi.fn(async () => {}).mockRejectedValueOnce(new Error('sensitive-test-marker'));
    const rabbitmq = vi.fn(async () => {});
    const app = testApp({ mysql, redis, rabbitmq });

    const alive = await app.inject('/healthz');
    expect(alive.statusCode).toBe(200);
    expect(alive.json()).toEqual({ ok: true });
    expect(mysql).not.toHaveBeenCalled();
    expect(redis).not.toHaveBeenCalled();
    expect(rabbitmq).not.toHaveBeenCalled();

    const unavailable = await app.inject('/readyz');
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json()).toEqual({
      error: { code: 'SERVICE_UNAVAILABLE', message: 'A required dependency is unavailable.' },
    });

    const recovered = await app.inject('/readyz');
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toEqual({ ok: true });
    expect(mysql).toHaveBeenCalledTimes(2);
    expect(redis).toHaveBeenCalledTimes(2);
    expect(rabbitmq).toHaveBeenCalledTimes(2);
  });

  it('bounds a readiness request when a dependency never replies', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const mysql = vi.fn(() => new Promise<void>(() => {}));
      const app = testApp({
        mysql,
        redis: vi.fn(async () => {}),
        rabbitmq: vi.fn(async () => {}),
      });
      const response = app.inject('/readyz');
      await vi.waitFor(() => expect(mysql).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(2000);
      expect((await response).statusCode).toBe(503);
    } finally {
      vi.useRealTimers();
    }
  });
});
