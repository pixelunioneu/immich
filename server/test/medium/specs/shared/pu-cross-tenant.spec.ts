import { seedAlbum, seedUser, startSharedApi, type SharedHarness } from 'test/medium/specs/shared/harness.js';

/**
PixelUnion: two tenants, one API process.

The two databases are filled with data that collides on purpose: the same user id, the same
email, the same API key, the same album id and name. The only thing that tells the tenants
apart is the Host header, so any answer that carries the other tenant's marker is a leak.
*/

const USER_ID = '11111111-1111-4111-8111-111111111111';
const ALBUM_ID = '22222222-2222-4222-8222-222222222222';
const EMAIL = 'same@example.com';
const API_KEY = 'the-same-api-key-in-both-tenants';
const auth = { 'x-api-key': API_KEY };

describe('shared API: two tenants in one process', () => {
  let harness: SharedHarness;

  beforeAll(async () => {
    harness = await startSharedApi({
      records: {
        // In the tenant file, but with no database behind it.
        nodb: {},
        elsewhere: { storageServer: 'cell2' },
        older: { version: '0.0.1' },
        paused: { status: 'suspended' },
      },
    });

    for (const name of ['alpha', 'beta']) {
      const tenant = harness.tenants[name];
      await seedUser(tenant, { id: USER_ID, email: EMAIL, name: `user-of-${name}`, apiKey: API_KEY });
      await seedAlbum(tenant, {
        id: ALBUM_ID,
        ownerId: USER_ID,
        albumName: 'Holiday',
        description: `album-of-${name}`,
      });
    }
  }, 120_000);

  afterAll(async () => {
    await harness?.close();
  });

  const get = (tenant: string, path: string, extra: Partial<Parameters<SharedHarness['request']>[0]> = {}) =>
    harness.request({ host: `${tenant}.shared.test`, path, headers: auth, ...extra });

  describe('tenant from the Host header', () => {
    it.each(['alpha', 'beta'])('serves %s its own user for the same credentials', async (name) => {
      const { status, json } = await get(name, '/api/users/me');
      expect(status).toBe(200);
      expect(json).toMatchObject({ id: USER_ID, email: EMAIL, name: `user-of-${name}` });
    });

    it.each(['alpha', 'beta'])('serves %s its own album for the same album id', async (name) => {
      const { status, json } = await get(name, `/api/albums/${ALBUM_ID}`);
      expect(status).toBe(200);
      expect(json).toMatchObject({ id: ALBUM_ID, albumName: 'Holiday', description: `album-of-${name}` });
    });

    it("gives each tenant its own external domain in the server's config", async () => {
      const alpha = await get('alpha', '/api/server/config');
      const beta = await get('beta', '/api/server/config');
      expect(alpha.json.externalDomain).toBe('https://alpha.shared.test');
      expect(beta.json.externalDomain).toBe('https://beta.shared.test');
    });

    it('ignores X-Forwarded-Host: the tenant is the Host header', async () => {
      const { json } = await get('alpha', '/api/users/me', {
        headers: { ...auth, 'x-forwarded-host': 'beta.shared.test', forwarded: 'host=beta.shared.test' },
      });
      expect(json.name).toBe('user-of-alpha');
    });

    it('accepts a port and any letter case in the Host header', async () => {
      const { json } = await harness.request({ host: 'BETA.Shared.Test:8443', path: '/api/users/me', headers: auth });
      expect(json.name).toBe('user-of-beta');
    });
  });

  describe('interleaving', () => {
    it('keeps tenants apart on one keep-alive connection, alternating Host', async () => {
      const agent = harness.keepAliveAgent();
      for (let index = 0; index < 20; index++) {
        const name = index % 2 === 0 ? 'alpha' : 'beta';
        const { status, json } = await get(name, '/api/users/me', { agent });
        expect(status).toBe(200);
        expect(json.name).toBe(`user-of-${name}`);
      }
    });

    it('keeps tenants apart under concurrent requests', async () => {
      const paths = ['/api/users/me', `/api/albums/${ALBUM_ID}`, '/api/albums', '/api/server/config'];
      const calls = Array.from({ length: 200 }, (_, index) => {
        const name = index % 2 === 0 ? 'alpha' : 'beta';
        const other = name === 'alpha' ? 'beta' : 'alpha';
        return get(name, paths[index % paths.length]).then(({ status, text }) => {
          expect(status).toBe(200);
          expect(text).toContain(name);
          expect(text).not.toContain(`-of-${other}`);
          expect(text).not.toContain(`${other}.shared.test`);
        });
      });
      await Promise.all(calls);
    });

    it('keeps tenants apart when requests with a body alternate on one connection', async () => {
      const agent = harness.keepAliveAgent();
      for (let index = 0; index < 10; index++) {
        const name = index % 2 === 0 ? 'alpha' : 'beta';
        const { status, json } = await harness.request({
          host: `${name}.shared.test`,
          method: 'PATCH',
          path: `/api/albums/${ALBUM_ID}`,
          headers: auth,
          body: { description: `album-of-${name}` },
          agent,
        });
        expect(status).toBe(200);
        expect(json.description).toBe(`album-of-${name}`);
      }

      for (const name of ['alpha', 'beta']) {
        const row = await harness.tenants[name].db
          .selectFrom('album')
          .select('description')
          .where('id', '=', ALBUM_ID)
          .executeTakeFirstOrThrow();
        expect(row.description).toBe(`album-of-${name}`);
      }
    });
  });

  describe('requests without a servable tenant', () => {
    it('answers the probe path without a tenant', async () => {
      const { status, json } = await harness.request({ host: '127.0.0.1', path: '/api/server/ping' });
      expect(status).toBe(200);
      expect(json).toEqual({ res: 'pong' });
    });

    it.each([
      ['no tenant label', 'shared.test'],
      ['an IP address', '127.0.0.1'],
      ['two labels', 'a.alpha.shared.test'],
      ['another domain', 'alpha.other.test'],
      ['a suffix trick', 'alpha.shared.test.evil.test'],
      ['an unknown tenant', 'gamma.shared.test'],
    ])('answers 404 for %s', async (_name, host) => {
      const { status, text } = await harness.request({ host, path: '/api/users/me', headers: auth });
      expect(status).toBe(404);
      expect(text).not.toContain('user-of-');
    });

    it.each([
      ['a tenant of another cell', 'elsewhere', 421],
      ['a tenant on another version', 'older', 421],
      ['a tenant that is not active', 'paused', 503],
      ['a tenant whose storage is missing', 'nodb', 503],
    ])('refuses %s', async (_name, tenant, expected) => {
      const { status, text } = await get(tenant, '/api/users/me');
      expect(status).toBe(expected);
      expect(text).not.toContain('user-of-');
    });

    it('does not say why a tenant was refused', async () => {
      const unknown = await get('gamma', '/api/users/me');
      expect(unknown.json).toEqual({ message: 'Not Found', statusCode: 404 });
    });
  });

  describe('no tenant, no data', () => {
    it('refuses a database query made outside a tenant context', async () => {
      const { UserRepository } = await import('src/repositories/user.repository.js');
      const users = harness.app.get(UserRepository);
      await expect(users.getList()).rejects.toThrow(/No tenant in context/);
    });

    it('refuses to name the media location outside a tenant context', async () => {
      const { StorageCore } = await import('src/cores/storage.core.js');
      expect(() => StorageCore.getMediaLocation()).toThrow(/No tenant in context/);
    });
  });
});
