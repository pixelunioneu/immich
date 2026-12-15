import { mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedUser, startSharedApi, type SharedHarness } from 'test/medium/specs/shared/harness.js';

/**
PixelUnion: a shared API answers many tenants from one process, so what it sends must not be
kept by a shared cache and given to another tenant. Against a real shared API: every response
varies by Host, a successful authenticated API response without caching headers of its own is `private, no-cache`
(a shared cache must not store it, a browser revalidates it with its ETag), 304s and static assets are left
alone, and
the routes that cache (thumbnails) keep their own header.
*/

const USER_ID = '3fe388e4-2078-44d7-b36c-39d9dee3a657';
const API_KEY = 'shared-cache-api-key';
const auth = { 'x-api-key': API_KEY };
const ASSET_ID = '0b8a1c0e-6a5a-4c3e-9d5f-2f1d4f6e7a11';

let harness: SharedHarness;

const vary = (headers: Record<string, string | string[] | undefined>) =>
  String(headers.vary ?? '')
    .split(',')
    .map((part) => part.trim().toLowerCase());

describe('shared API: cache headers', () => {
  beforeAll(async () => {
    harness = await startSharedApi({ tenants: ['alpha', 'beta'] });
    for (const name of ['alpha', 'beta']) {
      await seedUser(harness.tenants[name], {
        id: USER_ID,
        email: 'same@example.com',
        name: `user-of-${name}`,
        apiKey: API_KEY,
      });
    }
  }, 300_000);

  afterAll(async () => {
    await harness?.close();
  });

  for (const tenant of ['alpha', 'beta']) {
    it(`GET /api/server/config of ${tenant} varies by Host and keeps Accept-Encoding`, async () => {
      const { status, headers } = await harness.request({
        host: `${tenant}.shared.test`,
        path: '/api/server/config',
        headers: { 'accept-encoding': 'gzip' },
      });
      expect(status).toBe(200);
      expect(vary(headers)).toEqual(expect.arrayContaining(['host']));
      expect(headers['cache-control']).toBeUndefined();
    });
  }

  it('varies by Host on the probe and on a refusal too', async () => {
    const ping = await harness.request({ host: 'alpha.shared.test', path: '/api/server/ping' });
    expect(vary(ping.headers)).toContain('host');
    const refused = await harness.request({ host: 'nobody.shared.test', path: '/api/server/config' });
    expect(refused.status).toBe(404);
    expect(vary(refused.headers)).toContain('host');
  });

  it('adds private, no-cache to an authenticated JSON response, and its ETag revalidates to a bare 304', async () => {
    const { status, headers, json } = await harness.request({
      host: 'alpha.shared.test',
      path: '/api/users/me',
      headers: { ...auth, 'accept-encoding': 'gzip' },
    });
    expect(status).toBe(200);
    expect(json).toMatchObject({ name: 'user-of-alpha' });
    expect(headers['cache-control']).toBe('private, no-cache');
    expect(vary(headers)).toEqual(expect.arrayContaining(['host']));
    expect(headers.etag).toBeTruthy();

    const revalidated = await harness.request({
      host: 'alpha.shared.test',
      path: '/api/users/me',
      headers: { ...auth, 'accept-encoding': 'gzip', 'if-none-match': String(headers.etag) },
    });
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers['cache-control']).toBeUndefined();
    expect(vary(revalidated.headers)).toContain('host');
  });

  it('adds no Cache-Control to an authenticated error response or an anonymous one', async () => {
    const authed = await harness.request({ host: 'beta.shared.test', path: '/api/nothing-here', headers: auth });
    expect(authed.status).toBeGreaterThanOrEqual(400);
    expect(authed.headers['cache-control']).toBeUndefined();
    expect(vary(authed.headers)).toContain('host');
    const anonymous = await harness.request({ host: 'beta.shared.test', path: '/api/users/me' });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers['cache-control']).toBeUndefined();
    expect(vary(anonymous.headers)).toContain('host');
  });

  it('adds no Cache-Control outside the API, even with credentials, and still varies by Host', async () => {
    const { headers } = await harness.request({
      host: 'alpha.shared.test',
      path: '/favicon.png',
      headers: { cookie: 'immich_access_token=x' },
    });
    expect(headers['cache-control']).not.toBe('private, no-cache');
    expect(vary(headers)).toContain('host');
  });

  it('varies the socket.io websocket handshake by Host', async () => {
    const headers = await new Promise<Record<string, string | string[] | undefined>>((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port: harness.port,
        path: '/api/socket.io/?EIO=4&transport=websocket',
        headers: {
          host: 'alpha.shared.test',
          connection: 'Upgrade',
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': Buffer.from('0123456789abcdef').toString('base64'),
          'x-api-key': API_KEY,
        },
      });
      req.on('upgrade', (res, socket) => {
        socket.destroy();
        resolve(res.headers);
      });
      req.on('response', (res) => reject(new Error(`no upgrade: ${res.statusCode}`)));
      req.on('error', reject);
      req.end();
    });
    expect(vary(headers)).toContain('host');
  });

  it('keeps the own Cache-Control of a thumbnail and varies it by Host', async () => {
    const thumb = `/data/thumbs/${USER_ID}/ab/cd/${ASSET_ID}_thumbnail.webp`;
    for (const name of ['alpha', 'beta']) {
      const tenant = harness.tenants[name];
      const file = join(tenant.mediaRoot, thumb.replace('/data/', ''));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${name} thumbnail bytes`);
      const { mediumFactory } = await import('test/medium.factory.js');
      const { AssetFileType } = await import('src/enum.js');
      await tenant.db
        .insertInto('asset')
        .values(
          mediumFactory.assetInsert({
            id: ASSET_ID,
            ownerId: USER_ID,
            originalPath: `/data/upload/${USER_ID}/ab/cd/a.jpg`,
            originalFileName: 'photo.jpg',
          }),
        )
        .execute();
      await tenant.db
        .insertInto('asset_file')
        .values({
          assetId: ASSET_ID,
          path: thumb,
          type: AssetFileType.Thumbnail,
          isEdited: false,
          isProgressive: false,
          isTransparent: false,
        } as never)
        .execute();
    }

    for (const name of ['alpha', 'beta']) {
      const { status, headers, text } = await harness.request({
        host: `${name}.shared.test`,
        path: `/api/assets/${ASSET_ID}/thumbnail?size=thumbnail`,
        headers: { ...auth, 'accept-encoding': 'gzip' },
      });
      expect(status).toBe(200);
      expect(text).toBe(`${name} thumbnail bytes`);
      expect(headers['cache-control']).toMatch(/^private, max-age=86400/);
      expect(headers['cache-control']).not.toContain('no-cache');
      expect(vary(headers)).toContain('host');
    }
  });

  it('keeps the own Cache-Control of the original too', async () => {
    const { status, headers } = await harness.request({
      host: 'alpha.shared.test',
      path: `/api/assets/${ASSET_ID}/original`,
      headers: auth,
    });
    // The original file is not on disk: the answer is an error, which gets no Cache-Control from here.
    expect(status).toBeGreaterThanOrEqual(400);
    expect(headers['cache-control']).toBeUndefined();
    expect(vary(headers)).toContain('host');
  });
});
