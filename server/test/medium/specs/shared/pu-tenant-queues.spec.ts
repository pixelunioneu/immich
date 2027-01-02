import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { JobName, QueueCleanType, QueueName } from 'src/enum.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { TenantQueues } from 'src/tenancy/queue/tenant-queues.js';
import { tenantQueuePrefix } from 'src/tenancy/shared-settings.js';
import { runAsTenant } from 'src/tenancy/tenant-context.js';
import { TenantRegistry } from 'src/tenancy/tenant-registry.js';
import type { Tenant } from 'src/tenancy/tenant.js';
import { startSharedApi, type SharedHarness } from 'test/medium/specs/shared/harness.js';

/**
PixelUnion: the job queues of a shared API.

Valkey is one server for all tenants, so the BullMQ prefix is the whole of the isolation: a
job queued for one tenant must land under that tenant's prefix, where only that tenant's
worker looks, and a call made for one tenant must never touch another tenant's queue.
*/

const QUEUE = QueueName.BackgroundTask;
const CHECK = { name: JobName.AssetDeleteCheck } as const;

const eventually = async <T>(read: () => Promise<T>, done: (value: T) => boolean) => {
  const deadline = Date.now() + 10_000;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    value = await read();
  }
  return value;
};

describe('shared API: job queues per tenant', () => {
  let harness: SharedHarness;
  let jobs: JobRepository;
  let alpha: Tenant;
  let beta: Tenant;
  let redis: Redis;
  const connection = () => ({ host: harness.valkey!.host, port: harness.valkey!.port });
  const inAlpha = <T>(fn: () => T) => runAsTenant(alpha, fn);
  const inBeta = <T>(fn: () => T) => runAsTenant(beta, fn);
  const workers: Worker[] = [];

  const open = (maxActiveTenants: number) => {
    const connections: Redis[] = [];
    const queues = new TenantQueues({
      redis: connection(),
      keyPrefix: 'tenant',
      maxActiveTenants,
      defaultJobOptions: {},
      closeDelayMs: 0,
      createConnection: (options) => {
        const redis = new Redis(options);
        connections.push(redis);
        return redis;
      },
    });
    return { queues, connections };
  };

  const workerFor = (name: string, processor: ConstructorParameters<typeof Worker>[1]) => {
    const worker = new Worker(QUEUE, processor, {
      connection: connection(),
      prefix: tenantQueuePrefix('tenant', name),
    });
    workers.push(worker);
    return worker;
  };

  beforeAll(async () => {
    harness = await startSharedApi();
    jobs = harness.app.get(JobRepository);
    const registry = harness.app.get(TenantRegistry);
    alpha = await registry.resolve('alpha');
    beta = await registry.resolve('beta');
    redis = new Redis(connection());
  }, 120_000);

  afterAll(async () => {
    await redis?.quit();
    await harness?.close();
  });

  beforeEach(async () => {
    await redis.flushall();
    // The flush takes the tenant directory with it; put it back as its controller would.
    await harness.writeDirectory({ alpha: {}, beta: {} });
  });

  afterEach(async () => {
    await Promise.all(workers.splice(0).map((worker) => worker.close(true)));
  });

  /** Every key but the tenant directory, which the harness writes as its controller would. */
  const queueKeys = async () => {
    const keys = await redis.keys('*');
    return keys.filter((key) => !key.startsWith('{directory}:'));
  };

  const count = (tenant: 'alpha' | 'beta', state: 'waiting' | 'failed') =>
    (tenant === 'alpha' ? inAlpha : inBeta)(() => jobs.getJobCounts(QUEUE)).then((counts) => counts[state]);

  describe('where a job goes', () => {
    it("is received by the tenant's own worker and by no other", async () => {
      const received: Record<string, string[]> = { alpha: [], beta: [] };
      for (const name of ['alpha', 'beta']) {
        workerFor(name, (job) => Promise.resolve(void received[name].push(job.name)));
      }

      await inAlpha(() => jobs.queue(CHECK));

      await eventually(
        () => Promise.resolve(received.alpha.length),
        (length) => length > 0,
      );
      // Give a wrongly routed job time to show up on the other prefix.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(received.alpha).toEqual([JobName.AssetDeleteCheck]);
      expect(received.beta).toEqual([]);
    });

    it('keeps every key under the prefix of a tenant', async () => {
      await inAlpha(() => jobs.queue(CHECK));
      await inBeta(() => jobs.queue(CHECK));

      const keys = await queueKeys();
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) {
        expect(key).toMatch(/^tenant:\{(alpha|beta)\}:bull:/);
      }
      expect(keys.some((key) => key.startsWith('tenant:{alpha}:bull:'))).toBe(true);
      expect(keys.some((key) => key.startsWith('tenant:{beta}:bull:'))).toBe(true);
      expect(keys.filter((key) => key.includes('immich_bull'))).toEqual([]);
    });

    it('gives exact counts per tenant for 200 concurrent calls alternating between them', async () => {
      await Promise.all(
        Array.from({ length: 200 }, (_, index) => (index % 2 === 0 ? inAlpha : inBeta)(() => jobs.queue(CHECK))),
      );

      expect(await count('alpha', 'waiting')).toBe(100);
      expect(await count('beta', 'waiting')).toBe(100);
    });
  });

  describe('what a call can touch', () => {
    it('sees only its own tenant in counts and searches', async () => {
      await Promise.all([
        ...Array.from({ length: 3 }, () => inAlpha(() => jobs.queue(CHECK))),
        ...Array.from({ length: 5 }, () => inBeta(() => jobs.queue(CHECK))),
      ]);

      expect(await count('alpha', 'waiting')).toBe(3);
      expect(await count('beta', 'waiting')).toBe(5);
      expect(await inAlpha(() => jobs.searchJobs(QUEUE, {}))).toHaveLength(3);
      expect(await inBeta(() => jobs.searchJobs(QUEUE, {}))).toHaveLength(5);
    });

    it('pauses only its own tenant', async () => {
      await inAlpha(() => jobs.pause(QUEUE));

      expect(await inAlpha(() => jobs.isPaused(QUEUE))).toBe(true);
      expect(await inBeta(() => jobs.isPaused(QUEUE))).toBe(false);

      await inAlpha(() => jobs.resume(QUEUE));
      expect(await inAlpha(() => jobs.isPaused(QUEUE))).toBe(false);
    });

    it('empties only its own tenant', async () => {
      await Promise.all([
        ...Array.from({ length: 3 }, () => inAlpha(() => jobs.queue(CHECK))),
        ...Array.from({ length: 4 }, () => inBeta(() => jobs.queue(CHECK))),
      ]);

      await inAlpha(() => jobs.empty(QUEUE));

      expect(await count('alpha', 'waiting')).toBe(0);
      expect(await count('beta', 'waiting')).toBe(4);
    });

    it('clears the failed jobs of only its own tenant', async () => {
      for (const name of ['alpha', 'beta']) {
        workerFor(name, () => Promise.reject(new Error('fails on purpose')));
      }
      await Promise.all([
        ...Array.from({ length: 2 }, () => inAlpha(() => jobs.queue(CHECK))),
        ...Array.from({ length: 3 }, () => inBeta(() => jobs.queue(CHECK))),
      ]);
      await eventually(
        () => Promise.all([count('alpha', 'failed'), count('beta', 'failed')]),
        ([a, b]) => a === 2 && b === 3,
      );
      expect(await Promise.all([count('alpha', 'failed'), count('beta', 'failed')])).toEqual([2, 3]);

      await inAlpha(() => jobs.clear(QUEUE, QueueCleanType.Failed));

      expect(await count('alpha', 'failed')).toBe(0);
      expect(await count('beta', 'failed')).toBe(3);
    });

    it("removes the one job and no job that a tenant's worker names as its child", async () => {
      await Promise.all(Array.from({ length: 3 }, () => inBeta(() => jobs.queue(CHECK))));
      const update = { id: 'album', recipientId: 'recipient' };
      await inAlpha(() => jobs.queue({ name: JobName.NotifyAlbumUpdate, data: { ...update, delay: 60_000 } }));

      // The worker of alpha may write every key of alpha. BullMQ reads the children of a job
      // from a set beside it, and the members are whole keys: here they name the jobs of beta.
      const betaPrefix = `${tenantQueuePrefix('tenant', 'beta')}:${QUEUE}`;
      const betaJobs = await redis.lrange(`${betaPrefix}:wait`, 0, -1);
      expect(betaJobs).toHaveLength(3);
      const albumJob = `${tenantQueuePrefix('tenant', 'alpha')}:${QueueName.Notification}:${update.id}/${update.recipientId}`;
      expect(await redis.exists(albumJob)).toBe(1);
      await redis.sadd(`${albumJob}:dependencies`, ...betaJobs.map((id) => `${betaPrefix}:${id}`));

      await inAlpha(() => jobs.removeJob(JobName.NotifyAlbumUpdate, `${update.id}/${update.recipientId}`));

      expect(await redis.exists(albumJob)).toBe(0);
      expect(await count('beta', 'waiting')).toBe(3);
      expect(await redis.exists(...betaJobs.map((id) => `${betaPrefix}:${id}`))).toBe(3);
    });
  });

  describe('without a tenant', () => {
    it('rejects every queue call and creates no key', async () => {
      const calls: Array<() => unknown> = [
        () => jobs.queue(CHECK),
        () => jobs.queueAll([CHECK, CHECK]),
        () => jobs.isActive(QUEUE),
        () => jobs.isPaused(QUEUE),
        () => jobs.pause(QUEUE),
        () => jobs.resume(QUEUE),
        () => jobs.empty(QUEUE),
        () => jobs.clear(QUEUE, QueueCleanType.Failed),
        () => jobs.getJobCounts(QUEUE),
        () => jobs.searchJobs(QUEUE, {}),
        () => jobs.removeJob(JobName.AssetDeleteCheck, 'job-id'),
      ];

      for (const call of calls) {
        await expect(Promise.try(call)).rejects.toThrow(/No tenant in context/);
      }
      expect(await queueKeys()).toEqual([]);
    });
  });

  describe('TenantQueues on the shared connection', () => {
    it('does not break the queues of another tenant when one tenant is closed or evicted', async () => {
      const { queues, connections } = open(1);
      try {
        const first = queues.get(alpha, QUEUE);
        await first.add('one', {});

        // beta evicts alpha, which closes alpha's queue
        const second = queues.get(beta, QUEUE);
        await second.add('two', {});
        expect(connections[0].status).toBe('ready');

        await queues.get(alpha, QUEUE).add('three', {});
        // and closing a queue by hand is no different
        await queues.get(alpha, QUEUE).close();
        await expect(queues.get(beta, QUEUE).add('four', {})).resolves.toBeDefined();

        expect(connections).toHaveLength(1);
        expect(connections[0].status).toBe('ready');
        expect(
          await new Queue(QUEUE, { connection: connection(), prefix: tenantQueuePrefix('tenant', 'beta') }).count(),
        ).toBeGreaterThanOrEqual(1);
      } finally {
        await queues.close();
      }
      // quit() is answered before the socket is gone
      expect(
        await eventually(
          () => Promise.resolve(connections[0].status),
          (status) => status === 'end',
        ),
      ).toBe('end');
    });

    it('raises no listener warning with thousands of queues on the one connection', async () => {
      const warnings: Error[] = [];
      const onWarning = (warning: Error) => void warnings.push(warning);
      process.on('warning', onWarning);

      const names = Object.values(QueueName);
      const tenantCount = 400;
      const { queues, connections } = open(tenantCount);
      try {
        const created: Queue[] = [];
        for (let index = 0; index < tenantCount; index++) {
          for (const name of names) {
            created.push(queues.get({ name: `t${index}` } as Tenant, name));
          }
        }
        expect(created.length).toBeGreaterThan(3000);
        await Promise.all(created.map((queue) => queue.waitUntilReady()));
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(connections).toHaveLength(1);
        // The listeners really are on the one connection, and BullMQ raised its limit to match.
        const listeners = connections[0].listenerCount('close');
        expect(listeners).toBeGreaterThanOrEqual(created.length);
        expect(listeners).toBeLessThanOrEqual(connections[0].getMaxListeners());
      } finally {
        await queues.close();
        process.off('warning', onWarning);
      }

      expect(warnings.map((warning) => `${warning.name}: ${warning.message}`)).toEqual([]);
    }, 120_000);
  });

  describe('eviction', () => {
    let small: SharedHarness;
    let smallJobs: JobRepository;
    let smallAlpha: Tenant;
    let smallBeta: Tenant;

    beforeAll(async () => {
      small = await startSharedApi({ env: { PU_SHARED_MAX_ACTIVE_TENANTS: '1' } });
      smallJobs = small.app.get(JobRepository);
      const registry = small.app.get(TenantRegistry);
      smallAlpha = await registry.resolve('alpha');
      smallBeta = await registry.resolve('beta');
    }, 120_000);

    afterAll(async () => {
      await small?.close();
    });

    const run = (tenant: Tenant) => runAsTenant(tenant, () => smallJobs.queue(CHECK));
    const waiting = (tenant: Tenant) =>
      runAsTenant(tenant, () => smallJobs.getJobCounts(QUEUE)).then((counts) => counts.waiting);

    it('keeps queues working for tenants that take turns, one slot for both', async () => {
      for (let index = 0; index < 10; index++) {
        await run(index % 2 === 0 ? smallAlpha : smallBeta);
      }
      await Promise.all(Array.from({ length: 40 }, (_, index) => run(index % 2 === 0 ? smallAlpha : smallBeta)));

      expect(await waiting(smallAlpha)).toBe(25);
      expect(await waiting(smallBeta)).toBe(25);
    });
  });
});
