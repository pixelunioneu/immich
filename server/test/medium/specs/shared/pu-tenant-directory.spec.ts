import { createServer } from 'node:net';
import { ValkeyTenantDirectory } from 'src/tenancy/tenant-directory.js';
import { CELL, seedUser, startSharedApi, type SharedHarness } from 'test/medium/specs/shared/harness.js';

/**
The tenant directory lives in Valkey and is read on every request. These tests change it the
way its controller would and look at the very next request.
*/

const API_KEY = 'directory-key';

const directory = (port: number) =>
  new ValkeyTenantDirectory({
    connection: { host: '127.0.0.1', port, retryStrategy: () => 50 },
    prefix: 'directory',
    maxStaleMs: 600_000,
    maxRecords: 8,
  });
const USER_ID = '6c1c0a3e-2c6a-4b3e-9d5e-2f4b7c8d9e01';

describe('shared API: tenant directory on Valkey', () => {
  let harness: SharedHarness;

  beforeAll(async () => {
    harness = await startSharedApi();
    for (const name of ['alpha', 'beta']) {
      await seedUser(harness.tenants[name], {
        id: USER_ID,
        email: `${name}@example.test`,
        name: `user-of-${name}`,
        apiKey: API_KEY,
      });
    }
  }, 120_000);

  afterAll(async () => {
    await harness?.close();
  });

  afterEach(async () => {
    await harness.writeDirectory({ alpha: {}, beta: {} });
  });

  /** The status of the next request for `tenant`. */
  const me = (tenant: string) =>
    harness
      .request({ host: `${tenant}.shared.test`, path: '/api/users/me', headers: { 'x-api-key': API_KEY } })
      .then(({ status }) => status);

  it('serves both tenants from the directory', async () => {
    expect(await me('alpha')).toBe(200);
    expect(await me('beta')).toBe(200);
  });

  it('refuses a tenant on the next request after its status changes, and serves it again after', async () => {
    expect(await me('alpha')).toBe(200);
    await harness.setRecord('alpha', { status: 'unpaid' });
    expect(await me('alpha')).toBe(503);
    expect(await me('beta')).toBe(200);
    await harness.setRecord('alpha', { status: 'past_due' });
    expect(await me('alpha')).toBe(200);
  });

  it('refuses a tenant on the next request after it moves to another cell', async () => {
    await harness.setRecord('alpha', { storageServer: `${CELL}x` });
    expect(await me('alpha')).toBe(421);
    await harness.setRecord('alpha', { storageServer: CELL });
    expect(await me('alpha')).toBe(200);
  });

  it('forgets a tenant whose record is removed', async () => {
    await harness.setRecord('alpha', null);
    expect(await me('alpha')).toBe(404);
  });

  it('refuses a tenant without a version', async () => {
    await harness.setRecord('alpha', { version: undefined });
    expect(await me('alpha')).toBe(421);
  });

  it('refuses every tenant while the heartbeat is stale, and serves again once it is back', async () => {
    await harness.setHeartbeat(Date.now() - 601_000);
    expect(await me('alpha')).toBe(503);
    expect(await me('beta')).toBe(503);
    await harness.setHeartbeat(Date.now());
    expect(await me('alpha')).toBe(200);
  });

  it('refuses every tenant while the heartbeat is missing', async () => {
    await harness.setHeartbeat(null);
    expect(await me('alpha')).toBe(503);
  });

  describe('starting', () => {
    it('starts against a directory that has been written', async () => {
      const subject = directory(harness.valkey.port);
      await subject.start();
      await expect(subject.get('alpha')).resolves.toMatchObject({ name: 'alpha', status: 'active' });
      await subject.close();
    });

    it('does not start before the controller has written the directory', async () => {
      await harness.setHeartbeat(null);
      const subject = directory(harness.valkey.port);
      await expect(subject.start()).rejects.toThrow(/directory:heartbeat/);
      await subject.close();
    });

    it('does not start without Valkey', async () => {
      const port = await new Promise<number>((resolve) => {
        const server = createServer().listen(0, '127.0.0.1', () => {
          const { port } = server.address() as { port: number };
          server.close(() => resolve(port));
        });
      });
      const subject = directory(port);
      await expect(subject.start(500)).rejects.toThrow();
      await subject.close();
    });
  });
});
