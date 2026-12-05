import { Redis, type RedisOptions } from 'ioredis';
import { randomUUID } from 'node:crypto';
import {
  EVENT_MESSAGE_VERSION,
  encodeEventMessage,
  type TenantEventMessage,
} from 'src/tenancy/events/event-message.js';

/**
PixelUnion: the Valkey connections behind the tenant event channels.

Two connections of its own, one to publish and one to subscribe, so that nothing here shares a
connection with the queues or the socket.io adapter. The bus knows nothing about tenants: it
publishes on a channel it is given and hands every message it receives to its handler together
with the channel it came in on. What a channel name means is decided by the caller.
*/

export interface BusLogger {
  warn(message: string): void;
  error(message: string, stack?: string): void;
}

export type BusHandler = (channel: string, raw: string) => void | Promise<void>;

/**
Logs refused messages without letting a flood of them become a flood of log lines: the first
few in each window are written, the rest are counted and summed up when the window closes.
*/
export class DropLog {
  private windowStart = 0;
  private written = 0;
  private suppressed = 0;

  constructor(
    private write: (line: string) => void,
    private limit = 10,
    private windowMs = 60_000,
    private now: () => number = Date.now,
  ) {}

  drop(line: string) {
    const now = this.now();
    if (now - this.windowStart >= this.windowMs) {
      if (this.suppressed > 0) {
        this.write(`Dropped ${this.suppressed} more event messages in the last window`);
      }
      this.windowStart = now;
      this.written = 0;
      this.suppressed = 0;
    }
    if (this.written < this.limit) {
      this.written++;
      this.write(line);
    } else {
      this.suppressed++;
    }
  }
}

const QUIT_TIMEOUT_MS = 2000;

export class TenantEventBus {
  /** Names this process on the channels, so that it can skip its own messages. */
  readonly instanceId = randomUUID();

  private pub: Redis;
  private sub: Redis;
  private closed = false;

  constructor(
    options: RedisOptions,
    private logger: BusLogger,
  ) {
    this.pub = new Redis(options);
    this.sub = this.pub.duplicate();
    // ioredis reports every failed attempt to reconnect; a few of them are enough in a log.
    const errors = new DropLog((line) => this.logger.warn(line), 3);
    this.pub.on('error', (error) => errors.drop(`Event bus publisher: ${error.message}`));
    this.sub.on('error', (error) => errors.drop(`Event bus subscriber: ${error.message}`));
  }

  /** Publishes on `channel`. Never throws: a lost event is logged, the caller carries on. */
  publish(channel: string, message: Omit<TenantEventMessage, 'v' | 'origin'>): void {
    if (this.closed) {
      return;
    }
    try {
      const raw = encodeEventMessage({ v: EVENT_MESSAGE_VERSION, origin: this.instanceId, ...message });
      this.pub.publish(channel, raw).catch((error: Error) => {
        this.logger.warn(`Could not publish ${message.event}: ${error.message}`);
      });
    } catch (error: any) {
      this.logger.warn(`Could not publish ${message.event}: ${error?.message}`);
    }
  }

  /** Calls `handler` for every message on a channel that matches `pattern` (PSUBSCRIBE). */
  async psubscribe(pattern: string, handler: BusHandler): Promise<void> {
    this.sub.on('pmessage', (matched: string, channel: string, raw: string) => {
      if (matched === pattern) {
        this.dispatch(handler, channel, raw);
      }
    });
    await this.sub.psubscribe(pattern);
  }

  /** Calls `handler` for every message on exactly `channel`. */
  async subscribe(channel: string, handler: BusHandler): Promise<void> {
    this.sub.on('message', (received: string, raw: string) => {
      if (received === channel) {
        this.dispatch(handler, channel, raw);
      }
    });
    await this.sub.subscribe(channel);
  }

  /** A handler that throws must not take the process down: whoever publishes could make it throw. */
  private dispatch(handler: BusHandler, channel: string, raw: string) {
    try {
      Promise.resolve(handler(channel, raw)).catch((error: Error) => {
        this.logger.error(`Event bus handler failed: ${error?.message}`, error?.stack);
      });
    } catch (error: any) {
      this.logger.error(`Event bus handler failed: ${error?.message}`, error?.stack);
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const connection of [this.sub, this.pub]) {
      // QUIT on a connection that never came up would wait for it for ever.
      if (connection.status === 'ready') {
        try {
          await Promise.race([connection.quit(), new Promise((resolve) => setTimeout(resolve, QUIT_TIMEOUT_MS))]);
        } catch {
          // disconnected below
        }
      }
      connection.disconnect();
    }
  }
}
