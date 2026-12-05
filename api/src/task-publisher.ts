import { queueForType } from '@fcloud/shared';
import type { TaskMessage } from '@fcloud/shared';
import type { ConfirmChannel } from 'amqplib';
import { getRabbitmq } from './rabbitmq.js';
import { withTimeout } from './timeout.js';

const publishTimeoutMs = 3000;
const closeTimeoutMs = 500;

async function closePublisher(channel: ConfirmChannel): Promise<void> {
  await withTimeout(channel.close(), closeTimeoutMs).catch(() => undefined);
}

function sendConfirmed(channel: ConfirmChannel, message: TaskMessage): Promise<void> {
  return new Promise((resolve, reject) => {
    let returned = false;
    channel.once('return', () => { returned = true; });
    // RabbitMQ sends a mandatory return before its publisher acknowledgement.
    channel.sendToQueue(queueForType(message.type), Buffer.from(JSON.stringify(message)), {
      persistent: true,
      mandatory: true,
      contentType: 'application/json',
    }, (error) => {
      if (error || returned) reject(new Error('Broker did not accept the task.'));
      else resolve();
    });
  });
}

export async function publishTask(amqpUrl: string, message: TaskMessage): Promise<void> {
  let publisher: ConfirmChannel | undefined;
  let expired = false;
  const delivery = (async () => {
    const connection = await getRabbitmq(amqpUrl);
    if (expired) return;
    const channel = await connection.createConfirmChannel();
    channel.on('error', () => {
      // The confirmation callback handles channel loss without logging broker data.
    });
    if (expired) {
      await closePublisher(channel);
      return;
    }

    publisher = channel;
    await sendConfirmed(channel, message);
  })();

  try {
    await withTimeout(delivery, publishTimeoutMs);
  } finally {
    expired = true;
    if (publisher) await closePublisher(publisher);
  }
}
