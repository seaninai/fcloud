import { STATUS_CODES } from 'node:http';
import type { ApiError } from '@fcloud/shared';
import Fastify, { LogController } from 'fastify';
import type { FastifyReply, FastifyServerOptions } from 'fastify';
import { HttpError } from './http-error.js';
import { withTimeout } from './timeout.js';

interface DependencyChecks {
  mysql: () => Promise<unknown>;
  redis: () => Promise<unknown>;
  rabbitmq: () => Promise<unknown>;
}

const errorCodes: Readonly<Partial<Record<number, string>>> = {
  400: 'BAD_REQUEST',
  404: 'NOT_FOUND',
  503: 'SERVICE_UNAVAILABLE',
};

function errorResponse(code: string, message: string): ApiError {
  return { error: { code, message } };
}

function statusError(status: number): ApiError {
  const code = errorCodes[status] ?? (status >= 500 ? 'INTERNAL_ERROR' : `HTTP_${status}`);
  const message = STATUS_CODES[status] ?? 'Request failed';
  return errorResponse(code, message);
}

function sendRequestError(error: unknown, reply: FastifyReply): FastifyReply {
  const candidate = (error as { statusCode?: number }).statusCode;
  const status = candidate && candidate >= 400 && candidate <= 599 && Number.isInteger(candidate)
    ? candidate
    : 500;
  if (status >= 500) reply.log.error({ statusCode: status }, 'HTTP request failed');
  const body = error instanceof HttpError ? errorResponse(error.code, error.message) : statusError(status);
  return reply.code(status).send(body);
}

export function buildApp(checks: DependencyChecks, logger: FastifyServerOptions['logger'] = false, trustProxy: string[] = []) {
  const app = Fastify({
    logger,
    trustProxy: trustProxy.length ? trustProxy : false,
    logController: new LogController({ disableRequestLogging: true }),
    return503OnClosing: false,
    frameworkErrors: (error, _request, reply) => sendRequestError(error, reply),
    clientErrorHandler: (error, socket) => {
      if (error.code === 'ECONNRESET' || socket.destroyed) return;
      if (!socket.writable) {
        socket.destroy();
        return;
      }
      const status = error.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408
        : error.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400;
      const body = JSON.stringify(statusError(status));
      const headers = [
        `HTTP/1.1 ${status} ${STATUS_CODES[status]}`,
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(body)}`,
        'Connection: close',
      ];
      socket.end(`${headers.join('\r\n')}\r\n\r\n${body}`);
    },
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send(statusError(404));
  });
  app.setErrorHandler((error, _request, reply) => sendRequestError(error, reply));

  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async (_request, reply) => {
    try {
      const pending = Object.values(checks).map((check) => Promise.resolve().then(check));
      await withTimeout(Promise.all(pending), 2000);
      return { ok: true };
    } catch {
      return reply.code(503).send(errorResponse('SERVICE_UNAVAILABLE', 'A required dependency is unavailable.'));
    }
  });

  return app;
}
