import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Channel, ChannelModel, connect, ConsumeMessage } from 'amqplib';
import { QUEUES } from './queues';

const RABBITMQ_URL = 'amqp://admin:admin@localhost:5672';

@Injectable()
export class MessagingService implements OnModuleInit {
  private readonly logger = new Logger(MessagingService.name);
  private connection: ChannelModel;
  private channel: Channel;

  async onModuleInit() {
    // 1. One TCP connection from this app to RabbitMQ
    this.connection = await connect(RABBITMQ_URL);

    // 2. A channel: a lightweight "lane" inside the connection. All work happens on channels.
    this.channel = await this.connection.createChannel();

    // 3. Make sure the queue exists (creates it if missing, does nothing if it already exists)
    await this.channel.assertQueue(QUEUES.ORDER_CREATED, { durable: true });

    this.logger.log('Connected to RabbitMQ');
  }

  publish(queue: string, payload: object): void {
    // RabbitMQ only stores bytes, so we turn the object into JSON, then into a Buffer
    const body = Buffer.from(JSON.stringify(payload));
    this.channel.sendToQueue(queue, body);
    this.logger.log(`Published to "${queue}": ${body.toString()}`);
  }

  async consume<T>(
    queue: string,
    handler: (payload: T) => Promise<void>,
  ): Promise<void> {
    await this.channel.consume(
      queue,
      (msg) => {
        if (!msg) return; // RabbitMQ cancelled this consumer (e.g. queue deleted)
        // Safe because handleMessage catches every error itself.
        void this.handleMessage(queue, msg, handler);
      },
      // { noAck: true },

      // Manual ack: RabbitMQ keeps the message (Unacked) until we ack or nack it.
      { noAck: false },
    );
    this.logger.log(`Consuming from "${queue}"`);
  }

  private async handleMessage<T>(
    queue: string,
    msg: ConsumeMessage,
    handler: (payload: T) => Promise<void>,
  ): Promise<void> {
    // 1. Bad JSON will never succeed, no matter how often we retry -> discard it.
    let payload: T;
    try {
      // Bad JSON must not crash the worker.
      payload = JSON.parse(msg.content.toString()) as T;
    } catch {
      this.logger.error(`Invalid JSON on "${queue}" — discarding`);
      this.channel.nack(msg, false, false); // requeue = false
      return;
    }

    // 2. Run the handler. Success -> ack. Failure -> give it back for another try.
    try {
      await handler(payload);
      this.channel.ack(msg);
    } catch (err) {
      this.logger.warn(
        `Handler failed on "${queue}" (redelivered=${msg.fields.redelivered}): ${(err as Error).message} — requeueing`,
      );
      this.channel.nack(msg, false, true); // requeue = true
      // 3. nack(msg, false, true) means nack(message, allUpTo, requeue):
      // - allUpTo = false: only this one message
      //   - requeue = true: put it back in the queue
    }
  }
}
