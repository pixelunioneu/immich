import type { Queue, QueueOptions } from 'bullmq';
import type { Redis } from 'ioredis';
import { QueueName } from 'src/enum.js';
import { TenantQueues, type TenantQueuesOptions } from 'src/tenancy/queue/tenant-queues.js';
import type { Tenant } from 'src/tenancy/tenant.js';

const tenant = (name: string) => ({ name }) as Tenant;

type Fake = {
  name: string;
  opts: QueueOptions;
  close: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  fail: (error: Error) => void;
};

const setup = (options: Partial<TenantQueuesOptions> = {}) => {
  const created: Fake[] = [];
  const connection = { quit: vi.fn().mockResolvedValue('OK'), disconnect: vi.fn() } as unknown as Redis;
  const defaultJobOptions = { attempts: 1, removeOnComplete: true, removeOnFail: false };
  const queues = new TenantQueues({
    redis: {},
    keyPrefix: 'tenant',
    maxActiveTenants: 2,
    defaultJobOptions,
    createConnection: () => connection,
    createQueue: (name, opts) => {
      const listeners: Array<(error: Error) => void> = [];
      const fake: Fake = {
        name,
        opts,
        close: vi.fn().mockResolvedValue(void 0),
        on: vi.fn((_event: string, listener: (error: Error) => void) => {
          listeners.push(listener);
        }),
        fail: (error) => {
          for (const listener of listeners) {
            listener(error);
          }
        },
      };
      created.push(fake);
      return fake as unknown as Queue;
    },
    closeDelayMs: 0,
    ...options,
  });
  const forTenant = (name: string) => created.filter((fake) => fake.opts.prefix === `tenant:{${name}}:bull`);
  return { queues, created, connection, defaultJobOptions, forTenant };
};

describe(TenantQueues.name, () => {
  it('puts a tenant under the same prefix its own worker uses, with the default job options', () => {
    const { queues, created, defaultJobOptions } = setup();
    queues.get(tenant('alpha'), QueueName.BackgroundTask);
    expect(created).toHaveLength(1);
    expect(created[0].name).toBe(QueueName.BackgroundTask);
    expect(created[0].opts.prefix).toBe('tenant:{alpha}:bull');
    expect(created[0].opts.defaultJobOptions).toEqual(defaultJobOptions);
  });

  it('builds a queue once per tenant and name', () => {
    const { queues, created } = setup();
    const first = queues.get(tenant('alpha'), QueueName.BackgroundTask);
    expect(queues.get(tenant('alpha'), QueueName.BackgroundTask)).toBe(first);
    expect(queues.get(tenant('alpha'), QueueName.Notification)).not.toBe(first);
    expect(queues.get(tenant('beta'), QueueName.BackgroundTask)).not.toBe(first);
    expect(created).toHaveLength(3);
  });

  it('gives every tenant the one connection', () => {
    const { queues, created, connection } = setup();
    queues.get(tenant('alpha'), QueueName.BackgroundTask);
    queues.get(tenant('beta'), QueueName.BackgroundTask);
    expect(created.map((fake) => fake.opts.connection)).toEqual([connection, connection]);
  });

  it('refuses a tenant name that is not valid', () => {
    const { queues, created } = setup();
    expect(() => queues.get(tenant('Al:pha'), QueueName.BackgroundTask)).toThrow();
    expect(created).toHaveLength(0);
  });

  describe('eviction', () => {
    it('closes the queues of the least recently used tenant, and only those', () => {
      const { queues, forTenant, connection } = setup();
      queues.get(tenant('alpha'), QueueName.BackgroundTask);
      queues.get(tenant('alpha'), QueueName.Notification);
      queues.get(tenant('beta'), QueueName.BackgroundTask);
      queues.get(tenant('gamma'), QueueName.BackgroundTask);

      expect(forTenant('alpha').map((fake) => fake.close.mock.calls.length)).toEqual([1, 1]);
      expect(forTenant('beta')[0].close).not.toHaveBeenCalled();
      expect(forTenant('gamma')[0].close).not.toHaveBeenCalled();
      expect(connection.quit).not.toHaveBeenCalled();
      expect(connection.disconnect).not.toHaveBeenCalled();
    });

    it('counts a get as use', () => {
      const { queues, forTenant } = setup();
      queues.get(tenant('alpha'), QueueName.BackgroundTask);
      queues.get(tenant('beta'), QueueName.BackgroundTask);
      queues.get(tenant('alpha'), QueueName.BackgroundTask);
      queues.get(tenant('gamma'), QueueName.BackgroundTask);

      expect(forTenant('alpha')[0].close).not.toHaveBeenCalled();
      expect(forTenant('beta')[0].close).toHaveBeenCalledTimes(1);
    });

    it('builds new queues when an evicted tenant comes back', () => {
      const { queues, forTenant } = setup();
      const before = queues.get(tenant('alpha'), QueueName.BackgroundTask);
      queues.get(tenant('beta'), QueueName.BackgroundTask);
      queues.get(tenant('gamma'), QueueName.BackgroundTask);
      const after = queues.get(tenant('alpha'), QueueName.BackgroundTask);

      expect(after).not.toBe(before);
      expect(forTenant('alpha')).toHaveLength(2);
      expect(forTenant('alpha')[1].close).not.toHaveBeenCalled();
    });

    it('keeps the queues of an evicted tenant open for the grace period, so a call in flight finishes', () => {
      vi.useFakeTimers();
      try {
        const { queues, forTenant } = setup({ closeDelayMs: 1000 });
        queues.get(tenant('alpha'), QueueName.BackgroundTask);
        queues.get(tenant('beta'), QueueName.BackgroundTask);
        queues.get(tenant('gamma'), QueueName.BackgroundTask);

        expect(forTenant('alpha')[0].close).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1000);
        expect(forTenant('alpha')[0].close).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('survives a queue that fails to close', async () => {
      const { queues, forTenant } = setup();
      queues.get(tenant('alpha'), QueueName.BackgroundTask);
      forTenant('alpha')[0].close.mockRejectedValue(new Error('boom'));
      queues.get(tenant('beta'), QueueName.BackgroundTask);
      expect(() => queues.get(tenant('gamma'), QueueName.BackgroundTask)).not.toThrow();
      await Promise.resolve();
    });
  });

  describe('close', () => {
    it('closes every queue, pending evictions included, and the connection', async () => {
      const { queues, created, connection } = setup({ closeDelayMs: 60_000 });
      queues.get(tenant('alpha'), QueueName.BackgroundTask);
      queues.get(tenant('beta'), QueueName.BackgroundTask);
      queues.get(tenant('gamma'), QueueName.BackgroundTask);
      await queues.close();

      expect(created.map((fake) => fake.close.mock.calls.length)).toEqual([1, 1, 1]);
      expect(connection.quit).toHaveBeenCalledTimes(1);
    });

    it('refuses new queues afterwards', async () => {
      const { queues } = setup();
      await queues.close();
      expect(() => queues.get(tenant('alpha'), QueueName.BackgroundTask)).toThrow(/closed/);
    });

    it('can be called twice', async () => {
      const { queues, connection } = setup();
      queues.get(tenant('alpha'), QueueName.BackgroundTask);
      await queues.close();
      await queues.close();
      expect(connection.quit).toHaveBeenCalledTimes(1);
    });

    it('does not open a connection when nothing was asked for', async () => {
      const createConnection = vi.fn();
      const { queues } = setup({ createConnection });
      await queues.close();
      expect(createConnection).not.toHaveBeenCalled();
    });
  });

  it('reports an error of the shared connection once, not once per queue', () => {
    const onError = vi.fn();
    const { queues, created } = setup({ onError, errorIntervalMs: 60_000 });
    for (const name of [QueueName.BackgroundTask, QueueName.ThumbnailGeneration, QueueName.Search]) {
      queues.get(tenant('alpha'), name);
      queues.get(tenant('beta'), name);
    }

    const error = new Error('connection lost');
    for (const fake of created) {
      fake.fail(error);
    }

    expect(created).toHaveLength(6);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error, 0);
  });
});
