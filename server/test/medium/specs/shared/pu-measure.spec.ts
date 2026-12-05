import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueueName } from 'src/enum.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { TenantPools } from 'src/tenancy/database/tenant-pools.js';
import { runAsTenant } from 'src/tenancy/tenant-context.js';
import { TenantRegistry } from 'src/tenancy/tenant-registry.js';
import { seedAlbum, seedUser, startSharedApi, type SharedHarness } from 'test/medium/specs/shared/harness.js';

/**
Measurements of a shared API on one machine, not a test of anything. Skipped unless asked for:

  PU_MEASURE=1 npx vitest --config test/vitest.config.medium.mjs --run test/medium/specs/shared/pu-measure.spec.ts

Memory: the process is measured after a full garbage collection, before any tenant was
served, after every tenant was served (three requests and one queue call each), and after the
tenants' database pools were closed for being idle. The difference divided by the number of
tenants is what one tenant costs. The process is this test process, so the absolute numbers
include the test runner; the differences do not.

Throughput: a separate process sends requests over keep-alive connections, spread over the
tenants, while the CPU time of this process is taken before and after. Requests divided by
CPU seconds is what one core of the API process handles, whatever else the machine is doing.
The database runs in a container on the same machine and is not part of that number.
*/
const TENANTS = Number(process.env.PU_MEASURE_TENANTS ?? 40);
const SECONDS = Number(process.env.PU_MEASURE_SECONDS ?? 10);
const CONNECTIONS = Number(process.env.PU_MEASURE_CONNECTIONS ?? 32);
const USER_ID = '3fe388e4-2078-44d7-b36c-39d9dee3a657';
const ALBUM_ID = '7b0b1bbd-2bd0-4b07-9c2e-6f4f4f9de0a0';
const API_KEY = 'shared-measure-api-key';

const names = Array.from({ length: TENANTS }, (_, index) => `t${String(index).padStart(4, '0')}`);

setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc') as () => void;

const memory = () => {
  collect();
  collect();
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return { rss, heapUsed, external, arrayBuffers };
};

const perTenantKb = (after: ReturnType<typeof memory>, before: ReturnType<typeof memory>) => ({
  rssKb: Math.round((after.rss - before.rss) / TENANTS / 1024),
  heapUsedKb: Math.round((after.heapUsed - before.heapUsed) / TENANTS / 1024),
  externalKb: Math.round((after.external - before.external) / TENANTS / 1024),
});

describe.runIf(process.env.PU_MEASURE)('shared API: measurements', () => {
  let harness: SharedHarness;
  const results: Record<string, unknown> = { tenants: TENANTS, seconds: SECONDS, connections: CONNECTIONS };

  beforeAll(async () => {
    harness = await startSharedApi({
      tenants: names,
      valkey: true,
      env: {
        PU_SHARED_DB_CONNECTION_IDLE_SECONDS: '2',
        PU_SHARED_DB_POOL_IDLE_SECONDS: '4',
        PU_SHARED_DB_MAX_POOLS: String(TENANTS + 8),
        PU_SHARED_DB_MAX_CONNECTIONS: String(TENANTS * 4 + 16),
      },
    });
    for (const tenant of Object.values(harness.tenants)) {
      await seedUser(tenant, {
        id: USER_ID,
        email: 'same@example.com',
        name: `user-of-${tenant.name}`,
        apiKey: API_KEY,
      });
      await seedAlbum(tenant, { id: ALBUM_ID, ownerId: USER_ID, albumName: 'Holiday', description: tenant.name });
    }
  }, 1_800_000);

  afterAll(async () => {
    console.log(`PU_MEASURE_RESULT ${JSON.stringify(results)}`);
    if (process.env.PU_MEASURE_OUT) {
      writeFileSync(process.env.PU_MEASURE_OUT, JSON.stringify(results, null, 2));
    }
    await harness?.close();
  });

  const get = (tenant: string, path: string) =>
    harness.request({ host: `${tenant}.shared.test`, path, headers: { 'x-api-key': API_KEY } });

  it('memory per tenant', async () => {
    // Warm the code paths with a tenant that is not counted, so compiled code is not charged to tenants.
    const registry = harness.app.get(TenantRegistry);
    const jobs = harness.app.get(JobRepository);
    const serve = async (name: string) => {
      for (const path of ['/api/users/me', `/api/albums/${ALBUM_ID}`, '/api/server/config']) {
        const { status } = await get(name, path);
        expect(status).toBe(200);
      }
      const tenant = await registry.resolve(name);
      await runAsTenant(tenant, () => jobs.getJobCounts(QueueName.BackgroundTask));
    };

    const [warm, ...counted] = names;
    for (let round = 0; round < 20; round++) {
      await serve(warm);
    }
    await sleep(6000);
    const before = memory();

    for (const name of counted) {
      await serve(name);
    }
    const active = memory();
    const pools = harness.app.get(TenantPools).stats();

    await sleep(8000);
    const idle = memory();

    const tenants = counted.length;
    const scale = TENANTS / tenants;
    const activeKb = perTenantKb(active, before);
    const idleKb = perTenantKb(idle, before);
    results.memory = {
      countedTenants: tenants,
      poolsWhileActive: pools,
      poolsWhenIdle: harness.app.get(TenantPools).stats(),
      perActiveTenantKb: Object.fromEntries(
        Object.entries(activeKb).map(([key, value]) => [key, Math.round(value * scale)]),
      ),
      perIdleTenantKb: Object.fromEntries(
        Object.entries(idleKb).map(([key, value]) => [key, Math.round(value * scale)]),
      ),
      processMb: {
        before: Math.round(before.rss / 1024 / 1024),
        active: Math.round(active.rss / 1024 / 1024),
        idle: Math.round(idle.rss / 1024 / 1024),
      },
    };
  }, 1_800_000);

  it('requests per core', async () => {
    const run = promisify(execFile);
    const generator = join(import.meta.dirname, 'load-generator.mjs');
    const hosts = names.map((name) => `${name}.shared.test`).join(',');
    const scenarios: Array<[string, string, string, string]> = [
      ['probe, no tenant', hosts, '/api/server/ping', '-'],
      ['authenticated read, all tenants', hosts, '/api/users/me', API_KEY],
      ['authenticated read, one tenant', `${names[0]}.shared.test`, '/api/users/me', API_KEY],
      ['album with assets query, all tenants', hosts, `/api/albums/${ALBUM_ID}`, API_KEY],
    ];

    const throughput: Record<string, unknown> = {};

    // Control: what the process uses when nobody asks it anything.
    const idleBefore = process.cpuUsage();
    await sleep(SECONDS * 1000);
    const idleCpu = process.cpuUsage(idleBefore);
    results.idleCpuSecondsPerSecond = Number(((idleCpu.user + idleCpu.system) / 1e6 / SECONDS).toFixed(3));
    for (const [title, hostList, path, key] of scenarios) {
      // one short run to open pools and connections, not counted
      await run(process.execPath, [generator, String(harness.port), hostList, path, key, String(CONNECTIONS), '2']);

      const cpuBefore = process.cpuUsage();
      const { stdout } = await run(process.execPath, [
        generator,
        String(harness.port),
        hostList,
        path,
        key,
        String(CONNECTIONS),
        String(SECONDS),
      ]);
      const cpu = process.cpuUsage(cpuBefore);
      const load = JSON.parse(stdout) as {
        requests: number;
        errors: number;
        seconds: number;
        p50Ms: number;
        p99Ms: number;
      };
      const cpuSeconds = (cpu.user + cpu.system) / 1e6;
      expect(load.errors).toBe(0);
      throughput[title] = {
        requests: load.requests,
        wallSeconds: Number(load.seconds.toFixed(1)),
        requestsPerSecond: Math.round(load.requests / load.seconds),
        serverCpuSeconds: Number(cpuSeconds.toFixed(1)),
        requestsPerCpuSecond: Math.round(load.requests / cpuSeconds),
        p50Ms: load.p50Ms,
        p99Ms: load.p99Ms,
      };
    }
    results.throughput = throughput;
  }, 1_800_000);
});
