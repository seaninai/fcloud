import type { Duplex } from 'node:stream';
import { connect } from 'amqplib';
import type { ChannelModel } from 'amqplib';
import { withTimeout } from './timeout.js';

const timeoutMs = 1500;

interface Session {
  controller: AbortController;
  connection: Promise<ChannelModel>;
  model?: ChannelModel;
}

let session: Session | undefined;
let probe: Promise<void> | undefined;

function abortSession(current: Session): void {
  if (session === current) session = undefined;
  current.controller.abort();
  if (current.model) {
    // amqplib has no public force-close operation for an unresponsive broker.
    const connection = current.model.connection as ChannelModel['connection'] & { stream: Duplex };
    connection.stream.destroy(new Error('RabbitMQ connection closed.'));
  }
}

function getSession(url: string): Session {
  if (session) return session;

  const endpoint = new URL(url);
  if (!endpoint.searchParams.has('heartbeat')) endpoint.searchParams.set('heartbeat', '5');
  const controller = new AbortController();
  const current: Session = {
    controller,
    connection: connect(endpoint.href, { timeout: timeoutMs, signal: controller.signal })
      .then((model) => {
        current.model = model;
        model.on('error', () => {
          // The client may emit socket errors even with no request in flight.
        });
        model.once('close', () => {
          if (session === current) session = undefined;
        });
        if (session !== current) abortSession(current);
        return model;
      })
      .catch((error: unknown) => {
        if (session === current) session = undefined;
        throw error;
      }),
  };
  session = current;
  return current;
}

export function getRabbitmq(url: string): Promise<ChannelModel> {
  return getSession(url).connection;
}

export async function checkRabbitmq(url: string): Promise<void> {
  if (!probe) {
    const current = getSession(url);
    const operation = current.connection.then(async (connection) => {
      const channel = await connection.createChannel();
      await channel.close();
    });
    probe = withTimeout(operation, timeoutMs)
      .catch((error: unknown) => {
        abortSession(current);
        throw error;
      })
      .finally(() => { probe = undefined; });
  }
  return probe;
}

export async function closeRabbitmq(): Promise<void> {
  const current = session;
  session = undefined;
  if (!current) return;
  if (!current.model) {
    abortSession(current);
    return;
  }

  try {
    await withTimeout(current.model.close(), timeoutMs);
  } catch (error) {
    abortSession(current);
    throw error;
  }
}
