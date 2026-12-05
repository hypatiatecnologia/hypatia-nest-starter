import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import amqpConnectionManager, {
  AmqpConnectionManager,
  ChannelWrapper,
} from 'amqp-connection-manager';
import { ConfirmChannel, ConsumeMessage } from 'amqplib';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { AppConfig } from '../config/configuration';
import { withTimeout } from '../common/async/with-timeout';
import {
  CorrelationContext,
  sanitizeCorrelationId,
} from '../common/correlation/correlation.context';
import { RedisService } from '../redis/redis.service';
import { HypatiaEvent, EventHandler } from './rabbitmq.types';

// amqp-connection-manager retries forever; without these bounds a RabbitMQ
// outage hangs bootstrap (connect) or HTTP requests (buffered publish).
const CONNECT_TIMEOUT_MS = 30_000;
const PUBLISH_TIMEOUT_MS = 10_000;
const DEDUPE_TTL_SECONDS = 86_400;
// Delay before requeueing after a failed Redis claim — see claimDedupeKey().
const REQUEUE_BACKOFF_MS = 2_000;
// Upper bound for in-flight handlers to settle on shutdown. After the channel
// closes, ack/nack are silent no-ops and the dedupe claim stays, so the
// redelivery would be skipped as a duplicate — draining avoids losing events.
const SHUTDOWN_DRAIN_TIMEOUT_MS = 10_000;

const hypatiaEventSchema = z
  .object({
    eventId: z.string().min(1),
    type: z.string().min(1),
    occurredAt: z.string().min(1),
    correlationId: z.string().min(1).optional(),
    payload: z.unknown(),
  })
  .passthrough();

/**
 * RabbitMQ client for the Hypatia ecosystem.
 *
 * Topology (created automatically on connect):
 *   hypatia.events          — topic exchange (routing key = event type)
 *   hypatia.events.dlx      — dead-letter exchange
 *   {RABBITMQ_QUEUE}        — service queue, bound to the routing keys of the
 *                             registered handlers (only receives what it consumes)
 *   {RABBITMQ_QUEUE}.dlq    — dead-letter queue for failed messages
 *
 * Publisher usage (api archetype):
 *   await this.rabbitmq.publish('order.created', { orderId });
 *   // correlationId is taken from CorrelationContext when omitted
 *
 * Consumer usage (worker archetype):
 *   // In onModuleInit — BEFORE onApplicationBootstrap starts consuming:
 *   this.rabbitmq.registerHandler('order.created', (event) => this.handle(event));
 *
 * Why two lifecycle hooks: feature modules register handlers in onModuleInit;
 * this service connects and starts consuming in onApplicationBootstrap, which
 * Nest guarantees to run after ALL modules' onModuleInit. The handler map thus
 * drives the queue bindings in setupTopology(). Registering a handler after
 * bootstrap is a silent no-op — its binding never gets created.
 *
 * Message lifecycle on the consumer side (processMessage):
 *   parse + validate envelope → claim eventId in Redis BEFORE the handler
 *   (skip duplicates) → run handler → ack.
 *   Redis claim failure (infra outage) → requeue after a short backoff, so a
 *   Redis blip does not drain the queue into the DLQ.
 *   Handler/envelope failure → release claim + nack without requeue → the
 *   broker dead-letters to {queue}.dlq. If Redis DEL fails, the claim stays
 *   (TTL 24h): log the key and still DLQ — operators must delete
 *   the queue-scoped event:processed key before replay (ADR 0008).
 *
 * Management UI (local dev): http://localhost:15672 (RABBITMQ_USER / RABBITMQ_PASSWORD do .env)
 */
@Injectable()
export class RabbitMqService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RabbitMqService.name);
  private connection?: AmqpConnectionManager;
  private channel?: ChannelWrapper;
  private consumerTag?: string;
  private readonly handlers = new Map<string, EventHandler>();
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    private readonly config: ConfigService<AppConfig, true>,
    private readonly redis: RedisService,
  ) {}

  /** Register a handler per event type. Call from consumer classes in onModuleInit. */
  registerHandler(eventType: string, handler: EventHandler): void {
    this.handlers.set(eventType, handler);
  }

  // Consumer starts here (after all modules finished onModuleInit and registered handlers).
  async onApplicationBootstrap(): Promise<void> {
    const mode = this.config.get('rabbitmqMode', { infer: true });
    if (mode === 'off') {
      this.logger.log('RabbitMQ disabled (RABBITMQ_MODE=off)');
      return;
    }

    await this.connect();
    if (mode === 'consumer') {
      await this.startConsumer();
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.consumerTag && this.channel) {
      await this.channel.cancel(this.consumerTag).catch(() => undefined);
    }
    // Redis and Prisma disconnect in onApplicationShutdown, which Nest runs
    // after every onModuleDestroy — handlers can still release claims here.
    await this.drainInFlight();
    // The catches keep connection.close() running even when the channel already
    // died with the broker — shutdown must not leak the underlying socket.
    await this.channel
      ?.close()
      .catch((error: Error) => this.logger.warn(`RabbitMQ channel close failed: ${error.message}`));
    await this.connection
      ?.close()
      .catch((error: Error) =>
        this.logger.warn(`RabbitMQ connection close failed: ${error.message}`),
      );
  }

  private async drainInFlight(): Promise<void> {
    if (this.inFlight.size === 0) return;

    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), SHUTDOWN_DRAIN_TIMEOUT_MS);
    });
    const result = await Promise.race([
      Promise.allSettled([...this.inFlight]).then(() => 'drained' as const),
      timedOut,
    ]);
    clearTimeout(timer);
    if (result === 'timeout') {
      this.logger.warn(
        `RabbitMQ drain timed out after ${SHUTDOWN_DRAIN_TIMEOUT_MS}ms with ${this.inFlight.size} in-flight message(s); closing channel anyway`,
      );
    }
  }

  isEnabled(): boolean {
    return this.config.get('rabbitmqMode', { infer: true }) !== 'off';
  }

  /** Active connectivity probe for health checks when messaging is enabled. */
  checkConnection(): boolean {
    if (!this.isEnabled()) {
      return false;
    }

    return Boolean(this.connection?.isConnected());
  }

  async publish<T>(type: string, payload: T, correlationId?: string): Promise<void> {
    if (!this.isEnabled()) {
      this.logger.debug(`Skipped publish for ${type} (RabbitMQ off)`);
      return;
    }

    const event: HypatiaEvent<T> = {
      eventId: randomUUID(),
      type,
      occurredAt: new Date().toISOString(),
      correlationId: CorrelationContext.resolve(correlationId),
      payload,
    };

    const exchange = this.config.get('rabbitmqExchange', { infer: true });
    const body = Buffer.from(JSON.stringify(event));

    if (!this.channel) {
      throw new Error('RabbitMQ channel is not available');
    }

    // ChannelWrapper buffers while disconnected — without a timeout the caller
    // (usually an HTTP request) hangs for the whole outage. On timeout the
    // native timeout also removes unsent messages from ChannelWrapper's buffer.
    // A message already sent may still have reached the broker: a new call
    // generates a new eventId, so business retries need their own idempotency.
    await withTimeout(
      this.channel.publish(exchange, type, body, {
        persistent: true,
        contentType: 'application/json',
        messageId: event.eventId,
        correlationId: event.correlationId,
        timeout: PUBLISH_TIMEOUT_MS,
      }),
      PUBLISH_TIMEOUT_MS,
      `RabbitMQ publish (${type})`,
    );
  }

  private async connect(): Promise<void> {
    const url = this.config.get('rabbitmqUrl', { infer: true });
    // amqp-connection-manager reconnects automatically after network blips.
    this.connection = amqpConnectionManager.connect([url]);

    this.connection.on('connect', () => this.logger.log('RabbitMQ connected'));
    this.connection.on('disconnect', ({ err }) =>
      this.logger.warn(`RabbitMQ disconnected: ${err?.message ?? 'unknown'}`),
    );

    this.channel = this.connection.createChannel({
      setup: async (channel: ConfirmChannel) => {
        await this.setupTopology(channel);
      },
    });

    // ChannelWrapper emits 'error' (err, { name }) when a setup function
    // rejects (e.g. PRECONDITION_FAILED on assertQueue). Without a listener
    // Node treats it as an unhandled EventEmitter error and crashes.
    this.channel.on('error', (error: Error, info?: { name?: string }) => {
      this.logger.error(
        `RabbitMQ channel error (setup: ${info?.name ?? 'unknown'}): ${error.message}`,
        error.stack,
      );
    });

    const channel = this.channel;
    if (!channel) {
      throw new Error('RabbitMQ channel is not available');
    }

    // Fail fast: a broker that is down at boot should abort bootstrap (and be
    // caught by main.ts) instead of hanging forever without exposing /health.
    await withTimeout(channel.waitForConnect(), CONNECT_TIMEOUT_MS, 'RabbitMQ connect');
  }

  private async setupTopology(channel: ConfirmChannel): Promise<void> {
    const exchange = this.config.get('rabbitmqExchange', { infer: true });
    const dlx = this.config.get('rabbitmqDlxExchange', { infer: true });
    const queue = this.config.get('rabbitmqQueue', { infer: true });
    const dlq = `${queue}.dlq`;

    // Topic exchange: the routing key is the event type, and bindings act as
    // subscriptions — publishers never know who consumes. durable = topology
    // survives a broker restart (messages too, via `persistent` on publish).
    await channel.assertExchange(exchange, 'topic', { durable: true });
    await channel.assertExchange(dlx, 'direct', { durable: true });
    await channel.assertQueue(dlq, { durable: true });
    await channel.bindQueue(dlq, dlx, queue);
    await channel.assertQueue(queue, {
      durable: true,
      arguments: {
        'x-dead-letter-exchange': dlx,
        'x-dead-letter-routing-key': queue,
      },
    });
    // Bind only the event types this service handles — a `#` binding would
    // deliver every event in the ecosystem just to be acked and dropped.
    // Handlers are registered in onModuleInit, before connect() runs.
    for (const eventType of this.handlers.keys()) {
      await channel.bindQueue(queue, exchange, eventType);
    }
    // prefetch(1): the broker sends one unacked message at a time per consumer.
    // Slower than batching, but a crash loses at most one in-flight message and
    // work spreads evenly across replicas. Raise it if throughput demands.
    await channel.prefetch(1);
  }

  private async startConsumer(): Promise<void> {
    if (this.handlers.size === 0) {
      this.logger.warn('Consumer mode enabled but no handlers registered');
      return;
    }

    const channel = this.channel;
    if (!channel) {
      throw new Error('RabbitMQ channel is not available');
    }

    const queue = this.config.get('rabbitmqQueue', { infer: true });
    const { consumerTag } = await channel.consume(queue, (message) => this.handleMessage(message), {
      noAck: false,
    });
    this.consumerTag = consumerTag;
    this.logger.log(`Consuming queue ${queue} (${this.handlers.size} handler(s))`);
  }

  // Tracks each delivery so onModuleDestroy can drain it before closing.
  private handleMessage(message: ConsumeMessage | null): Promise<void> {
    const task = this.processMessage(message).finally(() => this.inFlight.delete(task));
    this.inFlight.add(task);
    return task;
  }

  private async processMessage(message: ConsumeMessage | null): Promise<void> {
    if (!message || !this.channel) return;

    let dedupeKey: string | undefined;
    try {
      const event = this.parseEvent(message);
      const handler = this.handlers.get(event.type);
      if (!handler) {
        this.logger.warn(`No handler for event type ${event.type}`);
        this.channel.ack(message);
        return;
      }

      // Idempotency: RabbitMQ delivers *at least once* — redeliveries happen on
      // consumer crash, network blips, or manual DLQ replays. Atomically claim
      // this eventId BEFORE running the handler (SET NX, 24h TTL) so processing
      // is suppressed within the TTL for replicas of THIS queue. Independent
      // subscriptions must not suppress each other when sharing Redis.
      const queue = this.config.get('rabbitmqQueue', { infer: true });
      dedupeKey = `event:processed:${encodeURIComponent(queue)}:${encodeURIComponent(event.eventId)}`;
      const claim = await this.claimDedupeKey(message, dedupeKey);
      if (claim === 'duplicate') {
        this.logger.debug(`Skipping duplicate event ${event.eventId}`);
        this.channel.ack(message);
        return;
      }
      if (claim === 'requeued') return;

      await CorrelationContext.runAsync(
        CorrelationContext.resolve(
          sanitizeCorrelationId(event.correlationId) ??
            sanitizeCorrelationId(message.properties?.correlationId?.toString()),
        ),
        async () => {
          await handler(event);
        },
      );
      this.channel.ack(message);
    } catch (error) {
      await this.deadLetterOnFailure(message, dedupeKey, error);
    }
  }

  /**
   * Claims the eventId in Redis before the handler runs.
   *
   * Redis being down is an infrastructure outage, not a poison message: the
   * message is requeued (after a short backoff) so a Redis blip does not drain
   * the queue into the DLQ. Redeliveries repeat until Redis recovers — the
   * ceiling is unbounded retries; if that ever hurts, cap redeliveries via
   * x-death count and dead-letter. A claim that times out but actually
   * succeeded is indistinguishable from a duplicate on redelivery
   * and can skip a handler that never ran (see ADRs 0006 and 0008).
   */
  private async claimDedupeKey(
    message: ConsumeMessage,
    dedupeKey: string,
  ): Promise<'claimed' | 'duplicate' | 'requeued'> {
    try {
      const claimed = await this.redis.setNx(dedupeKey, '1', DEDUPE_TTL_SECONDS);
      return claimed ? 'claimed' : 'duplicate';
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.error(
        `Failed to claim ${dedupeKey} (Redis unavailable?): ${err.message}. Requeueing for retry.`,
        err.stack,
      );
      // Back off before requeueing: RabbitMQ would otherwise redeliver
      // immediately, turning a Redis outage into a tight nack/redelivery loop.
      await new Promise((resolve) => setTimeout(resolve, REQUEUE_BACKOFF_MS));
      this.channel?.nack(message, false, true);
      return 'requeued';
    }
  }

  /**
   * Releases the Redis claim then nacks without requeue (DLQ).
   * If `del` fails the claim stays for up to 24h — log it so operators can
   * delete the key before replaying the DLQ message (otherwise replay is skipped).
   */
  private async deadLetterOnFailure(
    message: ConsumeMessage,
    dedupeKey: string | undefined,
    error: unknown,
  ): Promise<void> {
    const err = error instanceof Error ? error : new Error(String(error));
    this.logger.error(`Failed to process message: ${err.message}`, err.stack);
    if (dedupeKey) {
      await this.releaseDedupeClaim(dedupeKey);
    }
    this.channel?.nack(message, false, false);
  }

  private async releaseDedupeClaim(dedupeKey: string): Promise<void> {
    try {
      await this.redis.del(dedupeKey);
    } catch (releaseError) {
      const err = releaseError instanceof Error ? releaseError : new Error(String(releaseError));
      this.logger.error(
        `Failed to release dedupe claim ${dedupeKey}: ${err.message}. Delete this Redis key before replaying the DLQ message or the replay will be skipped as a duplicate.`,
        err.stack,
      );
    }
  }

  private parseEvent(message: ConsumeMessage): HypatiaEvent {
    const result = hypatiaEventSchema.safeParse(JSON.parse(message.content.toString()));
    if (!result.success) {
      throw new Error('Invalid HypatiaEvent envelope');
    }

    return result.data as HypatiaEvent;
  }
}
