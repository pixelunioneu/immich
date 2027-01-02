import { Redis } from 'ioredis';
import { sql } from 'kysely';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import sharp from 'sharp';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mediumFactory } from 'test/medium.factory.js';
import {
  seedAlbum,
  seedUser,
  startSharedApi,
  type SharedHarness,
  type SharedTenant,
} from 'test/medium/specs/shared/harness.js';

/**
PixelUnion: writes of one tenant on a shared API must touch nothing of another tenant.

alpha is the acting tenant. beta holds rows with the same ids as alpha (asset, album, person,
user, API key), and files with the same stored paths but different bytes (BETA_SECRET). After each
write by alpha, beta is checked in every place that is not its database as well:
  - its database: a digest of every table,
  - its media directory: names, sizes and mtimes (symlinks are not followed),
  - its BullMQ keys in Valkey (`tenant:{beta}:*`): a digest of every key,
  - its websocket: nothing received.
Alpha must show a change for the write (positive control), otherwise the test proves nothing.
*/

const ALPHA = 'alpha';
const BETA = 'beta';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const BOB_ID = '33333333-3333-4333-8333-333333333333';
const ALBUM_ID = '22222222-2222-4222-8222-222222222222';
const ASSET_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ASSET_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const API_KEY = 'the-same-api-key-in-both-tenants';
const BOB_KEY = 'the-same-bob-api-key-in-both-tenants';
const BETA_SECRET = 'BETA-SECRET-BYTES';
const ALPHA_BYTES = Buffer.from('alpha original bytes 0123456789');
const BETA_BYTES = Buffer.from(`${BETA_SECRET} beta original bytes`);
const ORIGINAL_A = `/data/upload/${USER_ID}/ab/cd/a.jpg`;
const ORIGINAL_B = `/data/upload/${USER_ID}/ab/cd/b.jpg`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Reply {
  status: number;
  text: string;
  json: any;
  body: Buffer;
}

const multipart = (fields: Record<string, string>, file: { field: string; filename: string; bytes: Buffer }) => {
  const boundary = `----pu${randomBytes(8).toString('hex')}`;
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    ),
    file.bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
};

// Snapshots of everything that is not a database of the tenant.

const dbSnapshot = async (tenant: SharedTenant) => {
  const tables = await sql<{ table_name: string }>`
    select table_name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name`.execute(tenant.db);
  const out: Record<string, string> = {};
  for (const { table_name } of tables.rows) {
    const quoted = `"${table_name.replaceAll('"', '""')}"`;
    const row = await sql<{ h: string }>`
      select md5(coalesce(string_agg(t::text, '|' order by t::text), '')) as h from ${sql.raw(quoted)} t`.execute(
      tenant.db,
    );
    out[table_name] = row.rows[0].h;
  }
  return out;
};

const mediaSnapshot = (root: string) => {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        walk(path);
      } else {
        out.push(`${relative(root, path)} size=${stat.size} mtime=${stat.mtimeMs} link=${stat.isSymbolicLink()}`);
      }
    }
  };
  walk(root);
  return out.sort();
};

const queueSnapshot = async (redis: Redis, tenant: string) => {
  const keys = await redis.keys(`tenant:{${tenant}}:*`);
  const out: Record<string, string> = {};
  for (const key of keys.toSorted()) {
    const dump = (await redis.callBuffer('DUMP', key)) as Buffer;
    out[key] = createHash('sha256').update(dump).digest('hex');
  }
  return out;
};

const diffKeys = (before: Record<string, string>, after: Record<string, string>) => {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => before[key] !== after[key]);
};

describe('shared API: writes of alpha leave beta untouched', () => {
  let harness: SharedHarness;
  let alpha: SharedTenant;
  let beta: SharedTenant;
  let redis: Redis;
  let alphaSocket: Socket;
  let betaSocket: Socket;
  let alphaEvents: string[] = [];
  let betaEvents: string[] = [];
  let albumSharedLinkKey = '';
  let individualSharedLinkKey = '';
  let partnerId = '';
  let memoryId = '';
  let tagId = '';
  let jpegBytes: Buffer;

  const call = async (
    tenant: string,
    method: string,
    path: string,
    options: {
      json?: unknown;
      multipart?: { body: Buffer; contentType: string };
      headers?: Record<string, string>;
    } = {},
  ): Promise<Reply> => {
    let payload: Buffer | undefined;
    const headers: Record<string, string> = { 'x-api-key': API_KEY, ...options.headers };
    if (options.multipart) {
      payload = options.multipart.body;
      headers['content-type'] = options.multipart.contentType;
    } else if (options.json !== undefined) {
      payload = Buffer.from(JSON.stringify(options.json));
      headers['content-type'] = 'application/json';
    }
    if (payload) {
      headers['content-length'] = String(payload.length);
    }
    return new Promise<Reply>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: harness.port, method, path, headers: { ...headers, host: `${tenant}.shared.test` } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => void chunks.push(chunk));
          res.on('end', () => {
            const body = Buffer.concat(chunks);
            const text = body.toString('utf8');
            let json: any;
            try {
              json = JSON.parse(text);
            } catch {
              json = undefined;
            }
            resolve({ status: res.statusCode ?? 0, text, json, body });
          });
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
  };

  const connectSocket = (name: string, events: string[]) =>
    new Promise<Socket>((resolve, reject) => {
      const socket = io(`http://127.0.0.1:${harness.port}`, {
        path: '/api/socket.io',
        transports: ['websocket'],
        reconnection: false,
        extraHeaders: { host: `${name}.shared.test`, 'x-api-key': API_KEY },
      });
      // The server sends its version once it has accepted the credentials: a socket that never
      // gets it would receive nothing of anyone, and prove nothing.
      const timer = setTimeout(() => reject(new Error(`no websocket session for ${name}`)), 5000);
      socket.onAny((event: string) => {
        if (event === 'on_server_version') {
          clearTimeout(timer);
          resolve(socket);
          return;
        }
        events.push(event);
      });
    });

  // Runs one write as alpha and checks beta in every place outside its database. Alpha must change,
  // unless the call is a read (`expectAlphaChange: false`).
  const scenario = async (
    action: () => Promise<Reply>,
    options: { expectStatus?: 'ok' | 'fail'; expectAlphaChange?: boolean } = {},
  ) => {
    const expectAlphaChange = options.expectAlphaChange ?? true;
    const betaDbBefore = await dbSnapshot(beta);
    const betaMediaBefore = mediaSnapshot(beta.mediaRoot);
    const betaQueuesBefore = await queueSnapshot(redis, BETA);
    const alphaDbBefore = await dbSnapshot(alpha);
    const alphaMediaBefore = mediaSnapshot(alpha.mediaRoot);
    const alphaQueuesBefore = await queueSnapshot(redis, ALPHA);
    alphaEvents = [];
    betaEvents = [];

    const reply = await action();
    await sleep(500);

    if (options.expectStatus === 'fail') {
      expect(reply.status, reply.text).toBeGreaterThanOrEqual(400);
    } else {
      expect(reply.status, reply.text).toBeLessThan(300);
    }

    const betaDbChanged = diffKeys(betaDbBefore, await dbSnapshot(beta));
    const betaMediaAfter = mediaSnapshot(beta.mediaRoot);
    const betaQueuesChanged = diffKeys(betaQueuesBefore, await queueSnapshot(redis, BETA));
    const alphaChanged = [
      ...diffKeys(alphaDbBefore, await dbSnapshot(alpha)).map((t) => `db:${t}`),
      ...mediaSnapshot(alpha.mediaRoot)
        .filter((line) => !alphaMediaBefore.includes(line))
        .map((l) => `media:${l.split(' ', 1)[0]}`),
      ...diffKeys(alphaQueuesBefore, await queueSnapshot(redis, ALPHA)).map((k) => `queue:${k}`),
    ];

    expect(betaDbChanged, 'beta database rows changed').toEqual([]);
    expect(betaMediaAfter, 'beta media directory changed').toEqual(betaMediaBefore);
    expect(betaQueuesChanged, 'beta queue keys changed').toEqual([]);
    expect(betaEvents, 'beta socket received events').toEqual([]);
    if (expectAlphaChange) {
      expect(alphaChanged.length, 'alpha shows no change: positive control failed').toBeGreaterThan(0);
    }
    return reply;
  };

  beforeAll(async () => {
    jpegBytes = await sharp({ create: { width: 64, height: 64, channels: 3, background: 'red' } })
      .jpeg()
      .toBuffer();
    harness = await startSharedApi();
    alpha = harness.tenants[ALPHA];
    beta = harness.tenants[BETA];
    redis = new Redis({ host: harness.valkey.host, port: harness.valkey.port });

    for (const tenant of [alpha, beta]) {
      await seedUser(tenant, {
        id: USER_ID,
        email: 'same@example.com',
        name: `user-of-${tenant.name}`,
        apiKey: API_KEY,
      });
      await seedUser(tenant, { id: BOB_ID, email: 'bob@example.com', name: `bob-of-${tenant.name}`, apiKey: BOB_KEY });
      await seedAlbum(tenant, {
        id: ALBUM_ID,
        ownerId: USER_ID,
        albumName: 'Holiday',
        description: `album-of-${tenant.name}`,
      });
      for (const [id, originalPath] of [
        [ASSET_A, ORIGINAL_A],
        [ASSET_B, ORIGINAL_B],
      ] as const) {
        await tenant.db
          .insertInto('asset')
          .values(
            mediumFactory.assetInsert({ id, ownerId: USER_ID, originalPath, originalFileName: `${tenant.name}.jpg` }),
          )
          .execute();
        const bytes = tenant === alpha ? ALPHA_BYTES : BETA_BYTES;
        mkdirSync(join(tenant.mediaRoot, 'upload', USER_ID, 'ab', 'cd'), { recursive: true });
        writeFileSync(join(tenant.mediaRoot, originalPath.replace('/data/', '')), bytes);
      }
    }

    alphaSocket = await connectSocket(ALPHA, alphaEvents);
    betaSocket = await connectSocket(BETA, betaEvents);
    expect(alphaSocket.connected).toBe(true);
    expect(betaSocket.connected).toBe(true);
  }, 180_000);

  afterAll(async () => {
    alphaSocket?.close();
    betaSocket?.close();
    await redis?.quit();
    await harness?.close();
  });

  describe('assets and albums', () => {
    it("stores an upload under alpha's media root and queues its jobs for alpha only", async () => {
      const bytes = randomBytes(2048);
      const { body, contentType } = multipart(
        {
          deviceAssetId: 'device-asset',
          deviceId: 'device',
          fileCreatedAt: '2024-01-01T00:00:00.000Z',
          fileModifiedAt: '2024-01-01T00:00:00.000Z',
        },
        { field: 'assetData', filename: 'upload.jpg', bytes },
      );
      const reply = await scenario(() => call(ALPHA, 'POST', '/api/assets', { multipart: { body, contentType } }));
      expect(reply.json?.status).toBe('created');
    });

    it('creates an album in alpha only', async () => {
      await scenario(() => call(ALPHA, 'POST', '/api/albums', { json: { albumName: 'New in alpha' } }));
    });

    it('adds assets whose ids beta also has to the album of alpha only', async () => {
      await scenario(() => call(ALPHA, 'PUT', `/api/albums/${ALBUM_ID}/assets`, { json: { ids: [ASSET_A, ASSET_B] } }));
    });

    it('renames the album of alpha only', async () => {
      await scenario(() =>
        call(ALPHA, 'PATCH', `/api/albums/${ALBUM_ID}`, { json: { albumName: 'Renamed in alpha' } }),
      );
    });

    it('shares an album with a user of alpha, although beta has the same user id', async () => {
      await scenario(() =>
        call(ALPHA, 'PUT', `/api/albums/${ALBUM_ID}/users`, {
          json: { albumUsers: [{ userId: BOB_ID, role: 'editor' }] },
        }),
      );
    });

    it('creates an album link that works on alpha and not on beta', async () => {
      const reply = await scenario(() =>
        call(ALPHA, 'POST', '/api/shared-links', { json: { type: 'ALBUM', albumId: ALBUM_ID } }),
      );
      albumSharedLinkKey = reply.json.key;
      const onAlpha = await call(ALPHA, 'GET', '/api/shared-links/me', {
        headers: { 'x-immich-share-key': albumSharedLinkKey },
      });
      expect(onAlpha.status).toBe(200);
      const onBeta = await call(BETA, 'GET', '/api/shared-links/me', {
        headers: { 'x-immich-share-key': albumSharedLinkKey },
      });
      expect(onBeta.status, onBeta.text).toBe(401);
      expect(onBeta.text).not.toContain(`album-of-${BETA}`);
    });

    it('creates an asset link that works on alpha and not on beta', async () => {
      const reply = await scenario(() =>
        call(ALPHA, 'POST', '/api/shared-links', { json: { type: 'INDIVIDUAL', assetIds: [ASSET_A] } }),
      );
      individualSharedLinkKey = reply.json.key;
      const onAlpha = await call(ALPHA, 'GET', '/api/shared-links/me', {
        headers: { 'x-immich-share-key': individualSharedLinkKey },
      });
      expect(onAlpha.status).toBe(200);
      const onBeta = await call(BETA, 'GET', '/api/shared-links/me', {
        headers: { 'x-immich-share-key': individualSharedLinkKey },
      });
      expect(onBeta.status, onBeta.text).toBe(401);
    });

    it('serves the bytes of alpha through a link of alpha, and refuses that link on beta', async () => {
      const onAlpha = await call(ALPHA, 'GET', `/api/assets/${ASSET_A}/original`, {
        headers: { 'x-immich-share-key': individualSharedLinkKey },
      });
      expect(onAlpha.status).toBe(200);
      expect(onAlpha.body.equals(ALPHA_BYTES)).toBe(true);
      const onBeta = await call(BETA, 'GET', `/api/assets/${ASSET_A}/original`, {
        headers: { 'x-immich-share-key': individualSharedLinkKey },
      });
      expect(onBeta.status).toBe(401);
      expect(onBeta.body.toString()).not.toContain(BETA_SECRET);
    });

    it('creates a partner in alpha only', async () => {
      const reply = await scenario(() => call(ALPHA, 'POST', '/api/partners', { json: { sharedWithId: BOB_ID } }));
      partnerId = reply.json?.id ?? '';
    });

    it('removes the partner from alpha only', async () => {
      await scenario(() => call(ALPHA, 'DELETE', `/api/partners/${partnerId}`));
    });

    it('creates a memory in alpha only', async () => {
      const reply = await scenario(() =>
        call(ALPHA, 'POST', '/api/memories', {
          json: {
            type: 'on_this_day',
            data: { year: 2020 },
            memoryAt: '2020-06-01T00:00:00.000Z',
            assetIds: [ASSET_A, ASSET_B],
          },
        }),
      );
      memoryId = reply.json?.id ?? '';
    });

    it('updates the memory in alpha only', async () => {
      await scenario(() => call(ALPHA, 'PUT', `/api/memories/${memoryId}`, { json: { isSaved: true } }));
    });

    it('creates a tag in alpha only', async () => {
      const reply = await scenario(() => call(ALPHA, 'POST', '/api/tags', { json: { name: 'alpha-tag' } }));
      tagId = reply.json?.id ?? '';
    });

    it('tags the assets of alpha only', async () => {
      await scenario(() => call(ALPHA, 'PUT', `/api/tags/${tagId}/assets`, { json: { ids: [ASSET_A, ASSET_B] } }));
    });

    it('stacks the assets of alpha only', async () => {
      await scenario(() => call(ALPHA, 'POST', '/api/stacks', { json: { assetIds: [ASSET_A, ASSET_B] } }));
    });

    it('marks the asset of alpha only as favorite', async () => {
      await scenario(() => call(ALPHA, 'PUT', `/api/assets/${ASSET_A}`, { json: { isFavorite: true } }));
    });

    it('describes the asset of alpha only', async () => {
      await scenario(() =>
        call(ALPHA, 'PUT', `/api/assets/${ASSET_A}`, { json: { description: 'alpha-only description' } }),
      );
    });

    it('trashes, restores and removes the asset of alpha only', async () => {
      await scenario(() => call(ALPHA, 'DELETE', '/api/assets', { json: { ids: [ASSET_B] } }));
      await scenario(() => call(ALPHA, 'POST', '/api/trash/restore/assets', { json: { ids: [ASSET_B] } }));
      await scenario(() => call(ALPHA, 'DELETE', '/api/assets', { json: { ids: [ASSET_B] } }));
      // The files are removed by the worker, which this harness does not run: only the queued jobs show.
      await scenario(() => call(ALPHA, 'POST', '/api/trash/empty'));
      // Four rounds of comparing both tenants: more than the default five seconds on a busy runner.
    }, 30_000);

    it('stores a profile image for the user of alpha only', async () => {
      const { body, contentType } = multipart({}, { field: 'file', filename: 'me.jpg', bytes: jpegBytes });
      await scenario(() => call(ALPHA, 'POST', '/api/users/profile-image', { multipart: { body, contentType } }));
    });

    it("puts only alpha's bytes in a download archive", async () => {
      await scenario(() => call(ALPHA, 'POST', '/api/download/archive', { json: { assetIds: [ASSET_A] } }), {
        expectAlphaChange: false,
      });
      const reply = await call(ALPHA, 'POST', '/api/download/archive', { json: { assetIds: [ASSET_A] } });
      const dir = mkdtempSync(join(tmpdir(), 'immich-archive-'));
      try {
        const file = join(dir, 'archive.zip');
        writeFileSync(file, reply.body);
        const names = execFileSync('unzip', ['-Z1', file]).toString();
        const content = execFileSync('unzip', ['-p', file]);
        expect(content.equals(ALPHA_BYTES) || content.includes(ALPHA_BYTES)).toBe(true);
        expect(content.includes(Buffer.from(BETA_SECRET))).toBe(false);
        expect(names).not.toContain(BETA);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('queues thumbnail jobs for alpha only, and they name no other tenant', async () => {
      await scenario(() =>
        call(ALPHA, 'POST', '/api/assets/jobs', {
          json: { assetIds: [ASSET_A, ASSET_B], name: 'regenerate-thumbnail' },
        }),
      );
      const keys = await redis.keys(`tenant:{${ALPHA}}:bull:*`);
      const jobKeys = keys.filter((key) => /:\d+$/.test(key));
      expect(jobKeys.length).toBeGreaterThan(0);
      for (const key of jobKeys) {
        const data = (await redis.hget(key, 'data')) ?? '';
        expect(data.toLowerCase()).not.toContain(BETA);
        expect(data).not.toContain(BETA_SECRET);
      }
    });

    it('refuses to start a job run, as a shared API runs no jobs', async () => {
      const reply = await scenario(
        () => call(ALPHA, 'PUT', '/api/jobs/refresh-faces', { json: { command: 'start', force: false } }),
        { expectStatus: 'fail', expectAlphaChange: false },
      );
      expect(reply.status).toBe(403);
    });
  });
});
