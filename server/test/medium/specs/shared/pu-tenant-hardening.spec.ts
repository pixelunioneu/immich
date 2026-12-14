import { mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedUser, startSharedApi, type SharedHarness } from 'test/medium/specs/shared/harness.js';

/**
PixelUnion: the checks of the third hardening round, against a real shared API with real
Postgres and Valkey: what the storage route says, a media root that is a link, an OAuth login
that names another tenant's host, and the sockets of a tenant that moves away.
*/

const USER_ID = '3fe388e4-2078-44d7-b36c-39d9dee3a657';
const API_KEY = 'shared-hardening-api-key';
const auth = { 'x-api-key': API_KEY };
const GiB = 1024 ** 3;

const TEMPLATE = [
  'machineLearning:',
  '  enabled: false',
  'oauth:',
  '  enabled: true',
  '  issuerUrl: http://127.0.0.1:9/{tenant}',
  '  clientId: client-{tenant}',
  '  clientSecret: not-a-secret',
  '',
].join('\n');

let harness: SharedHarness;

const authorize = (redirectUri: string) =>
  harness.request({ host: 'alpha.shared.test', method: 'POST', path: '/api/oauth/authorize', body: { redirectUri } });

const get = (tenant: string, path: string) => harness.request({ host: `${tenant}.shared.test`, path, headers: auth });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('shared API: hardening', () => {
  const sockets: Socket[] = [];

  beforeAll(async () => {
    harness = await startSharedApi({ tenants: ['alpha', 'beta', 'linked'], configTemplate: TEMPLATE });
    for (const name of ['alpha', 'beta']) {
      await seedUser(harness.tenants[name], {
        id: USER_ID,
        email: 'same@example.com',
        name: `user-of-${name}`,
        apiKey: API_KEY,
      });
    }
    // The root of `linked` is a link to the root of alpha, with alpha's files and database user behind it.
    const { linked, alpha } = harness.tenants;
    rmSync(linked.mediaRoot, { recursive: true });
    mkdirSync(dirname(linked.mediaRoot), { recursive: true });
    symlinkSync(alpha.mediaRoot, linked.mediaRoot);
    await seedUser(linked, { id: USER_ID, email: 'same@example.com', name: 'user-of-linked', apiKey: API_KEY });
  }, 300_000);

  afterAll(async () => {
    for (const socket of sockets) {
      socket.disconnect();
    }
    await harness?.close();
  });

  describe('GET /api/server/storage', () => {
    it('gives a tenant without a quota its own usage and no volume totals', async () => {
      const { status, json } = await get('alpha', '/api/server/storage');
      expect(status).toBe(200);
      expect(json).toMatchObject({ diskSizeRaw: 0, diskAvailableRaw: 0, diskUsagePercentage: 0, diskUseRaw: 0 });
    });

    it('answers from the quota of the tenant that has one', async () => {
      await harness.setRecord('alpha', { quotaGb: 2 });
      await harness.setRecord('beta', { quotaGb: 5 });
      const alpha = await get('alpha', '/api/server/storage');
      const beta = await get('beta', '/api/server/storage');
      expect(alpha.json).toMatchObject({ diskSizeRaw: 2 * GiB, diskAvailableRaw: 2 * GiB, diskUseRaw: 0 });
      expect(beta.json).toMatchObject({ diskSizeRaw: 5 * GiB });
      await harness.setRecord('alpha', {});
      await harness.setRecord('beta', {});
    });
  });

  describe('a media root that is a link', () => {
    it('refuses the tenant behind the link and serves the tenant the link points at', async () => {
      const linked = await get('linked', '/api/users/me');
      expect(linked.status).toBe(503);
      expect(linked.text).not.toContain('user-of-');
      const alpha = await get('alpha', '/api/users/me');
      expect(alpha.status).toBe(200);
      expect(alpha.json).toMatchObject({ name: 'user-of-alpha' });
    });
  });

  describe('POST /api/oauth/authorize', () => {
    it('refuses a redirect URI on the host of another tenant', async () => {
      const { status, json } = await authorize('http://beta.shared.test/auth/login');
      expect(status).toBe(400);
      expect(json).toMatchObject({ message: 'Invalid redirect URI' });
    });

    it('does not refuse the own host or the mobile scheme (the identity provider is not there, so something else fails)', async () => {
      for (const uri of ['http://alpha.shared.test/auth/login', 'app.immich:///oauth-callback']) {
        const { json } = await authorize(uri);
        expect(json).not.toMatchObject({ message: 'Invalid redirect URI' });
      }
    });
  });

  describe('a socket of a tenant that moves to another cell', () => {
    it('is closed within a few seconds, while the other tenant keeps its socket', async () => {
      const connect = (host: string) => {
        const socket = io(`http://127.0.0.1:${harness.port}`, {
          path: '/api/socket.io',
          transports: ['websocket'],
          reconnection: false,
          extraHeaders: { host, 'x-api-key': API_KEY },
        });
        sockets.push(socket);
        return socket;
      };
      const alpha = connect('alpha.shared.test');
      const beta = connect('beta.shared.test');
      await Promise.all(
        [alpha, beta].map(
          (socket) =>
            new Promise<void>((resolve, reject) => {
              socket.once('connect', () => resolve());
              socket.once('connect_error', reject);
              setTimeout(() => reject(new Error('no connection')), 10_000);
            }),
        ),
      );
      await sleep(500);
      expect(alpha.connected).toBe(true);

      await harness.setRecord('alpha', { storageServer: 'cell2' });
      const end = Date.now() + 12_000;
      while (alpha.connected && Date.now() < end) {
        await sleep(250);
      }
      expect(alpha.connected).toBe(false);
      expect(beta.connected).toBe(true);
    }, 60_000);
  });
});
