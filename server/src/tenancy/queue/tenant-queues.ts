import { DefaultJobOptions, Queue, QueueOptions } from 'bullmq';
import { Redis, RedisOptions } from 'ioredis';
import { QueueName } from 'src/enum.js';
import { sharedApiSettings, sharedSettings } from 'src/tenancy/shared-mode.js';
import { tenantQueuePrefix } from 'src/tenancy/shared-settings.js';
import type { Tenant } from 'src/tenancy/tenant.js';

/**
PixelUnion: the BullMQ queues of a shared API, one set per tenant, built on first use.

A tenant's jobs live under `tenantQueuePrefix(keyPrefix, tenant)`, the prefix the tenant's own
worker listens on. That prefix is the whole of the isolation on the shared Valkey, so it is
only ever derived from a `Tenant` (whose name was validated at activation) and never from a
string a caller supplies.

All queues of all tenants share ONE ioredis connection. BullMQ treats a connection it was
handed as the caller's: closing a `Queue` built on it releases the Queue's own listeners and
leaves the connection open (`shared` in `RedisConnection.close`). That is what makes it safe to
close one tenant's queues while another tenant's are in use, and it is why `close()` below, not
the queues, ends the connection. BullMQ also raises the connection's listener limit itself
for every queue it attaches, so thousands of queues do not trip `MaxListenersExceededWarning`
(the medium spec for this class proves it).

Tenants are kept in an LRU of at most `maxActiveTenants`. A tenant that falls out has its
queues closed, but only after a grace period: a caller may still be halfway through a call on
one (`drain` and `clean` make several round trips), and a queue closed under it would fail it.
*/

const DEFAULT_CLOSE_DELAY_MS = 30_000;
const DEFAULT_ERROR_INTERVAL_MS = 10_000;

export interface TenantQueuesOptions {
  redis: RedisOptions;
  keyPrefix: string;
  maxActiveTenants: number;
  defaultJobOptions: DefaultJobOptions;
  /** How long an evicted tenant's queues stay open before they are closed. */
  closeDelayMs?: number;
  /**
  Told about connection trouble, at most once per `errorIntervalMs`. Every queue hears every
  error of the one connection, so without this an outage would be reported once per queue.
  */
  onError?: (error: Error, suppressed: number) => void;
  errorIntervalMs?: number;
  /** Test seam: builds the one connection. */
  createConnection?: (options: RedisOptions) => Redis;
  /** Test seam: builds a Queue. */
  createQueue?: (name: QueueName, options: QueueOptions) => Queue;
}

export class TenantQueues {
  /** Least recently used first. */
  private tenants = new Map<string, Map<QueueName, Queue>>();
  private pendingClose = new Set<{ queues: Queue[]; timer: NodeJS.Timeout }>();
  private connection?: Redis;
  private closed = false;
  private lastErrorAt = 0;
  private suppressedErrors = 0;

  constructor(private options: TenantQueuesOptions) {}

  /** The queue for a tenant, built on first use. Throws once `close()` has been called. */
  get(tenant: Tenant, name: QueueName): Queue {
    if (this.closed) {
      throw new Error('Tenant queues are closed');
    }

    // Validates the tenant name too: nothing is created from an unvalidated one.
    const prefix = tenantQueuePrefix(this.options.keyPrefix, tenant.name);

    let queues = this.tenants.get(tenant.name);
    if (queues) {
      // Re-insert so iteration order stays least recently used first.
      this.tenants.delete(tenant.name);
    } else {
      queues = new Map();
    }
    this.tenants.set(tenant.name, queues);
    this.makeRoom(tenant.name);

    let queue = queues.get(name);
    if (!queue) {
      const options: QueueOptions = {
        connection: this.connect(),
        prefix,
        defaultJobOptions: this.options.defaultJobOptions,
      };
      queue = this.options.createQueue ? this.options.createQueue(name, options) : new Queue(name, options);
      // Without a listener BullMQ prints the error itself, once per queue.
      queue.on('error', this.onQueueError);
      queues.set(name, queue);
    }
    return queue;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    const queues = this.tenants
      .values()
      .flatMap((entry) => entry.values())
      .toArray();
    this.tenants.clear();
    for (const pending of this.pendingClose) {
      clearTimeout(pending.timer);
      queues.push(...pending.queues);
    }
    this.pendingClose.clear();

    await Promise.allSettled(queues.map((queue) => queue.close()));
    const { connection } = this;
    this.connection = undefined;
    await connection?.quit().catch(() => connection.disconnect());
  }

  private onQueueError = (error: Error) => {
    const now = Date.now();
    if (now - this.lastErrorAt < (this.options.errorIntervalMs ?? DEFAULT_ERROR_INTERVAL_MS)) {
      this.suppressedErrors++;
      return;
    }
    const suppressed = this.suppressedErrors;
    this.lastErrorAt = now;
    this.suppressedErrors = 0;
    this.options.onError?.(error, suppressed);
  };

  private connect(): Redis {
    if (!this.connection) {
      const create = this.options.createConnection ?? ((options: RedisOptions) => new Redis(options));
      this.connection = create({ ...this.options.redis });
    }
    return this.connection;
  }

  /** Evicts the least recently used tenants until there are at most `maxActiveTenants`, never the one just used. */
  private makeRoom(keep: string) {
    for (const [name, queues] of this.tenants) {
      if (this.tenants.size <= this.options.maxActiveTenants) {
        return;
      }
      if (name === keep) {
        continue;
      }
      this.tenants.delete(name);
      this.closeLater(queues.values().toArray());
    }
  }

  private closeLater(queues: Queue[]) {
    if (queues.length === 0) {
      return;
    }

    const closeAll = () => Promise.allSettled(queues.map((queue) => queue.close()));
    const delay = this.options.closeDelayMs ?? DEFAULT_CLOSE_DELAY_MS;
    if (delay <= 0) {
      void closeAll();
      return;
    }

    const pending = {
      queues,
      timer: setTimeout(() => {
        this.pendingClose.delete(pending);
        void closeAll();
      }, delay),
    };
    pending.timer.unref();
    this.pendingClose.add(pending);
  }
}

/** The queues of a shared API process, from the validated settings. */
export const createTenantQueues = (options: {
  redis: RedisOptions;
  defaultJobOptions: DefaultJobOptions;
  onError?: (error: Error, suppressed: number) => void;
}) =>
  new TenantQueues({
    ...options,
    keyPrefix: sharedSettings().keyPrefix,
    maxActiveTenants: sharedApiSettings().maxActiveTenants,
  });
