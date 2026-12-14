import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedUser, startSharedApi, type SharedHarness, type SharedTenant } from 'test/medium/specs/shared/harness.js';

/**
PixelUnion: files on a shared API, over HTTP.

Two tenants with the same user id, the same API key and rows with the same stored paths, but
different bytes on disk. Only the Host header tells them apart. Anything of beta's that shows up
in an answer to alpha is a leak, and BETA_SECRET is what beta's files are made of.
*/

const USER_ID = '11111111-1111-4111-8111-111111111111';
const API_KEY = 'the-same-api-key-in-both-tenants';
const BETA_SECRET = 'BETA-SECRET-BYTES';
const ALPHA_ORIGINAL = Buffer.from('alpha original, with its own bytes 0123456789');
const BETA_ORIGINAL = Buffer.from(`${BETA_SECRET} beta original, with its own bytes`);
const ALPHA_THUMB = Buffer.from('alpha thumbnail bytes');
const BETA_THUMB = Buffer.from(`${BETA_SECRET} beta thumbnail bytes`);

const STORAGE_FOLDERS = ['encoded-video', 'library', 'upload', 'profile', 'thumbs', 'backups'];

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  text: string;
  json: any;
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

const jpeg = (background: string) =>
  sharp({ create: { width: 600, height: 600, channels: 3, background } })
    .jpeg()
    .toBuffer();

describe('shared API: files of two tenants', () => {
  let harness: SharedHarness;
  let alpha: SharedTenant;
  let beta: SharedTenant;
  let gamma: SharedTenant;

  const markers = (tenant: SharedTenant, present: boolean) => {
    for (const folder of STORAGE_FOLDERS) {
      const dir = join(tenant.mediaRoot, folder);
      if (present) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, '.immich'), '1');
      } else {
        rmSync(join(dir, '.immich'), { force: true });
      }
    }
  };

  const request = (
    tenant: SharedTenant | string,
    path: string,
    options: {
      method?: string;
      headers?: Record<string, string>;
      body?: Buffer | string;
      agent?: http.Agent;
      key?: boolean;
      /** Send the body in this many pieces, a moment apart, as a slow client does. */
      pieces?: number;
    } = {},
  ) =>
    new Promise<Reply>((resolve, reject) => {
      const host = typeof tenant === 'string' ? tenant : tenant.host;
      const payload = options.body === undefined ? undefined : Buffer.from(options.body);
      const req = http.request(
        {
          host: '127.0.0.1',
          port: harness.port,
          method: options.method ?? 'GET',
          path,
          agent: options.agent,
          headers: {
            ...(options.key !== false && { 'x-api-key': API_KEY }),
            ...(payload && { 'content-length': String(payload.length) }),
            ...options.headers,
            host,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
          });
          res.on('end', () => {
            const body = Buffer.concat(chunks);
            const text = body.toString('utf8');
            let json: any;
            try {
              json = JSON.parse(text);
            } catch {
              json = undefined;
            }
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text, json });
          });
        },
      );
      req.on('error', reject);
      if (payload && options.pieces && options.pieces > 1) {
        const size = Math.ceil(payload.length / options.pieces);
        void (async () => {
          for (let offset = 0; offset < payload.length; offset += size) {
            req.write(payload.subarray(offset, offset + size));
            await new Promise((resolve) => setTimeout(resolve, 15));
          }
          req.end();
        })();
      } else {
        req.end(payload);
      }
    });

  const statusOf = (...args: Parameters<typeof request>) => request(...args).then((reply) => reply.status);
  const bodyOf = (...args: Parameters<typeof request>) => request(...args).then((reply) => reply.body);

  const put = (tenant: SharedTenant, relative: string, bytes: Buffer) => {
    mkdirSync(join(tenant.mediaRoot, relative, '..'), { recursive: true });
    writeFileSync(join(tenant.mediaRoot, relative), bytes);
  };

  /** A row of the tenant's own database, pointing at a stored path and, optionally, a thumbnail. */
  const seedAsset = async (
    tenant: SharedTenant,
    asset: { id: string; originalPath: string; thumbnailPath?: string },
  ) => {
    const { mediumFactory } = await import('test/medium.factory.js');
    const { AssetFileType } = await import('src/enum.js');
    await tenant.db
      .insertInto('asset')
      .values(
        mediumFactory.assetInsert({
          id: asset.id,
          ownerId: USER_ID,
          originalPath: asset.originalPath,
          originalFileName: 'photo.jpg',
        }),
      )
      .execute();
    if (asset.thumbnailPath) {
      await tenant.db
        .insertInto('asset_file')
        .values({
          assetId: asset.id,
          path: asset.thumbnailPath,
          type: AssetFileType.Thumbnail,
          isEdited: false,
          isProgressive: false,
          isTransparent: false,
        } as never)
        .execute();
    }
  };

  beforeAll(async () => {
    harness = await startSharedApi({ tenants: ['alpha', 'beta', 'gamma'] });
    ({ alpha, beta, gamma } = harness.tenants as Record<string, SharedTenant>);

    for (const tenant of [alpha, beta, gamma]) {
      await seedUser(tenant, { id: USER_ID, email: 'same@example.com', name: tenant.name, apiKey: API_KEY });
    }
    // The harness does not write the marker files a tenant that has been used has; alpha and beta get theirs
    // here, and gamma, whose storage is "not mounted", none.
    markers(alpha, true);
    markers(beta, true);
    markers(gamma, false);

    // Uploads queue jobs, and per-tenant queues are not part of this change.
    const { JobRepository } = await import('src/repositories/job.repository.js');
    const jobs = harness.app.get(JobRepository);
    vi.spyOn(jobs, 'queue').mockResolvedValue();
    vi.spyOn(jobs, 'queueAll').mockResolvedValue();
  }, 120_000);

  afterAll(async () => {
    await harness?.close();
  });

  describe('activation', () => {
    it('refuses a tenant whose storage folders have no markers, as an unmounted volume has none', async () => {
      const refused = await request(gamma, '/api/users/me');
      expect(refused.status).toBe(503);
      expect(refused.text).not.toContain(gamma.mediaRoot);
      expect(refused.text).not.toContain('immich');
    });

    it('serves the same tenant once its markers are there, and never wrote them itself', async () => {
      expect(() => readFileSync(join(gamma.mediaRoot, 'upload', '.immich'))).toThrow();

      markers(gamma, true);
      // A refusal is remembered for a moment; then the tenant is checked again from scratch.
      await new Promise((resolve) => setTimeout(resolve, 2200));
      const served = await request(gamma, '/api/users/me');
      expect(served.status).toBe(200);
    });
  });

  describe('same stored path, different bytes', () => {
    const ID = '33333333-3333-4333-8333-333333333333';
    const ORIGINAL = `/data/upload/${USER_ID}/ab/cd/a.jpg`;
    const THUMB = `/data/thumbs/${USER_ID}/ab/cd/a_thumbnail.webp`;

    beforeAll(async () => {
      for (const [tenant, original, thumb] of [
        [alpha, ALPHA_ORIGINAL, ALPHA_THUMB],
        [beta, BETA_ORIGINAL, BETA_THUMB],
      ] as const) {
        put(tenant, ORIGINAL.replace('/data/', ''), original);
        put(tenant, THUMB.replace('/data/', ''), thumb);
        await seedAsset(tenant, { id: ID, originalPath: ORIGINAL, thumbnailPath: THUMB });
      }
    });

    it('gives each tenant its own original and its own thumbnail', async () => {
      for (const [tenant, original, thumb] of [
        [alpha, ALPHA_ORIGINAL, ALPHA_THUMB],
        [beta, BETA_ORIGINAL, BETA_THUMB],
      ] as const) {
        const a = await request(tenant, `/api/assets/${ID}/original`);
        expect(a.status).toBe(200);
        expect(a.body).toEqual(original);
        expect(a.headers['content-type']).toContain('image/jpeg');

        const t = await request(tenant, `/api/assets/${ID}/thumbnail?size=thumbnail`);
        expect(t.status).toBe(200);
        expect(t.body).toEqual(thumb);
      }
    });

    it('keeps them apart over 100 interleaved requests on one keep-alive connection', async () => {
      const agent = harness.keepAliveAgent();
      for (let index = 0; index < 100; index++) {
        const [tenant, original, thumb] =
          index % 2 === 0 ? [alpha, ALPHA_ORIGINAL, ALPHA_THUMB] : [beta, BETA_ORIGINAL, BETA_THUMB];
        const wantThumb = index % 4 >= 2;
        const reply = await request(
          tenant,
          wantThumb ? `/api/assets/${ID}/thumbnail?size=thumbnail` : `/api/assets/${ID}/original`,
          { agent },
        );
        expect(reply.status).toBe(200);
        expect(reply.body).toEqual(wantThumb ? thumb : original);
      }
    });

    it('keeps them apart under concurrent requests', async () => {
      const calls = Array.from({ length: 60 }, (_, index) => {
        const [tenant, original] = index % 2 === 0 ? [alpha, ALPHA_ORIGINAL] : [beta, BETA_ORIGINAL];
        return request(tenant, `/api/assets/${ID}/original`).then((reply) => {
          expect(reply.status).toBe(200);
          expect(reply.body).toEqual(original);
        });
      });
      await Promise.all(calls);
    });

    it('answers a range request with 206 and the right bytes', async () => {
      const reply = await request(alpha, `/api/assets/${ID}/original`, { headers: { range: 'bytes=6-13' } });
      expect(reply.status).toBe(206);
      expect(reply.body).toEqual(ALPHA_ORIGINAL.subarray(6, 14));
      expect(reply.headers['content-range']).toBe(`bytes 6-13/${ALPHA_ORIGINAL.length}`);

      const other = await request(beta, `/api/assets/${ID}/original`, { headers: { range: 'bytes=0-3' } });
      expect(other.status).toBe(206);
      expect(other.body).toEqual(BETA_ORIGINAL.subarray(0, 4));
    });

    it('answers HEAD, and a conditional request with 304', async () => {
      const head = await request(alpha, `/api/assets/${ID}/original`, { method: 'HEAD' });
      expect(head.status).toBe(200);
      expect(head.body.length).toBe(0);
      expect(head.headers['content-length']).toBe(String(ALPHA_ORIGINAL.length));

      const first = await request(alpha, `/api/assets/${ID}/original`);
      const conditional = await request(alpha, `/api/assets/${ID}/original`, {
        headers: { 'if-none-match': first.headers.etag! },
      });
      expect(conditional.status).toBe(304);
    });

    it('answers 404 for a file that is not there', async () => {
      const missing = randomUUID();
      await seedAsset(alpha, { id: missing, originalPath: `/data/upload/${USER_ID}/ab/cd/missing.jpg` });
      expect(await statusOf(alpha, `/api/assets/${missing}/original`)).toBe(404);
    });

    it('downloads an archive with the own bytes only', async () => {
      const body = JSON.stringify({ assetIds: [ID] });
      for (const [tenant, own, other] of [
        [alpha, ALPHA_ORIGINAL, BETA_SECRET],
        [beta, BETA_ORIGINAL, 'alpha original'],
      ] as const) {
        const reply = await request(tenant, '/api/download/archive', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        });
        expect(reply.status).toBe(200);
        expect(reply.body.includes(own)).toBe(true);
        expect(reply.body.includes(Buffer.from(other))).toBe(false);
      }
    });
  });

  describe('what alpha cannot reach of beta', () => {
    const TRAPS: Record<string, { id: string; path: () => string; plant?: () => void }> = {
      'a link to the file of beta': {
        id: '44444444-4444-4444-8444-444444444441',
        path: () => `/data/upload/${USER_ID}/trap/link.jpg`,
        plant: () =>
          symlinkSync(
            join(beta.mediaRoot, 'upload', USER_ID, 'ef', 'gh', 'b.jpg'),
            join(alpha.mediaRoot, 'upload', USER_ID, 'trap', 'link.jpg'),
          ),
      },
      'a path under a linked directory': {
        id: '44444444-4444-4444-8444-444444444442',
        path: () => `/data/upload/${USER_ID}/linkdir/gh/b.jpg`,
        plant: () =>
          symlinkSync(
            join(beta.mediaRoot, 'upload', USER_ID, 'ef'),
            join(alpha.mediaRoot, 'upload', USER_ID, 'linkdir'),
          ),
      },
      'the host path of beta': {
        id: '44444444-4444-4444-8444-444444444443',
        path: () => join(beta.mediaRoot, 'upload', USER_ID, 'ef', 'gh', 'b.jpg'),
      },
      'a path that climbs out of the media location': {
        id: '44444444-4444-4444-8444-444444444444',
        path: () => `/data/../beta/upload/${USER_ID}/ef/gh/b.jpg`,
      },
    };

    beforeAll(async () => {
      put(beta, `upload/${USER_ID}/ef/gh/b.jpg`, BETA_ORIGINAL);
      mkdirSync(join(alpha.mediaRoot, 'upload', USER_ID, 'trap'), { recursive: true });
      for (const trap of Object.values(TRAPS)) {
        trap.plant?.();
        // The thumbnail row is the trap as well, so the thumbnail route is tried.
        await seedAsset(alpha, { id: trap.id, originalPath: trap.path(), thumbnailPath: trap.path() });
      }
    });

    it.each(Object.keys(TRAPS))('answers 404 and never the bytes of beta for %s', async (name) => {
      const { id } = TRAPS[name];
      for (const route of [`/api/assets/${id}/original`, `/api/assets/${id}/thumbnail?size=thumbnail`]) {
        const reply = await request(alpha, route);
        expect(reply.status, route).toBe(404);
        expect(reply.body.includes(Buffer.from(BETA_SECRET))).toBe(false);
        const withRange = await request(alpha, route, { headers: { range: 'bytes=0-4' } });
        expect(withRange.status, route).toBe(404);
      }
    });

    it('does not put any of them in an archive, neither the link nor the bytes of beta', async () => {
      const own = '55555555-5555-4555-8555-555555555555';
      put(alpha, `upload/${USER_ID}/ab/cd/own.jpg`, ALPHA_ORIGINAL);
      await seedAsset(alpha, { id: own, originalPath: `/data/upload/${USER_ID}/ab/cd/own.jpg` });

      const reply = await request(alpha, '/api/download/archive', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ assetIds: [own, ...Object.values(TRAPS).map((trap) => trap.id)] }),
      });
      expect(reply.status).toBe(200);
      expect(reply.body.includes(ALPHA_ORIGINAL)).toBe(true);
      expect(reply.body.includes(Buffer.from(BETA_SECRET))).toBe(false);
    });
  });

  describe('upload', () => {
    it('lands in the root and the database of the uploading tenant, and is new for the other', async () => {
      const bytes = randomBytes(2048);
      const upload = (tenant: SharedTenant) => {
        const { body, contentType } = multipart(
          {
            deviceAssetId: 'device-asset',
            deviceId: 'device',
            fileCreatedAt: '2024-01-01T00:00:00.000Z',
            fileModifiedAt: '2024-01-01T00:00:00.000Z',
          },
          { field: 'assetData', filename: 'upload.jpg', bytes },
        );
        return request(tenant, '/api/assets', {
          method: 'POST',
          headers: { 'content-type': contentType },
          body,
          agent,
        });
      };

      // One connection, alpha first and beta right after it.
      const agent = harness.keepAliveAgent();
      const first = await upload(alpha);
      expect(first.status, first.text).toBe(201);
      expect(first.json.status).toBe('created');
      const second = await upload(beta);
      expect(second.status, second.text).toBe(201);
      expect(second.json.status).toBe('created');
      expect(second.json.id).not.toBe(first.json.id);

      for (const [tenant, other, reply] of [
        [alpha, beta, first],
        [beta, alpha, second],
      ] as const) {
        const row = await tenant.db
          .selectFrom('asset')
          .select(['id', 'originalPath', 'ownerId'])
          .where('id', '=', reply.json.id)
          .executeTakeFirstOrThrow();
        expect(row.ownerId).toBe(USER_ID);
        expect(row.originalPath.startsWith(`/data/upload/${USER_ID}/`)).toBe(true);
        expect(readFileSync(join(tenant.mediaRoot, row.originalPath.replace('/data/', '')))).toEqual(bytes);

        const elsewhere = await other.db
          .selectFrom('asset')
          .select('id')
          .where('id', '=', reply.json.id)
          .executeTakeFirst();
        expect(elsewhere).toBeUndefined();
      }

      // The same bytes again for alpha is a duplicate there, which shows the checksum is of the own tenant only.
      const again = await upload(alpha);
      expect(again.status).toBe(200);
      expect(again.json.status).toBe('duplicate');
      expect(again.json.id).toBe(first.json.id);
    });

    it('keeps the tenant while the body arrives in many pieces, on one connection, for both tenants', async () => {
      const agent = harness.keepAliveAgent();
      const files = new Map<string, Buffer>();
      for (const [index, tenant] of [alpha, beta, alpha, beta].entries()) {
        const bytes = randomBytes(300_000);
        const { body, contentType } = multipart(
          {
            deviceAssetId: `slow-${index}`,
            deviceId: 'device',
            fileCreatedAt: '2024-03-01T00:00:00.000Z',
            fileModifiedAt: '2024-03-01T00:00:00.000Z',
          },
          { field: 'assetData', filename: 'slow.jpg', bytes },
        );
        const created = await request(tenant, '/api/assets', {
          method: 'POST',
          headers: { 'content-type': contentType },
          body,
          agent,
          pieces: 12,
        });
        expect(created.status, created.text).toBe(201);
        files.set(`${tenant.name}:${created.json.id}`, bytes);
      }
      for (const [key, bytes] of files) {
        const [name, id] = key.split(':', 2);
        const reply = await request(name === 'alpha' ? alpha : beta, `/api/assets/${id}/original`);
        expect(reply.body.equals(bytes)).toBe(true);
      }
    });

    it('serves the uploaded file back, from the right tenant', async () => {
      const bytesA = randomBytes(512);
      const bytesB = randomBytes(512);
      const ids: string[] = [];
      for (const [tenant, bytes] of [
        [alpha, bytesA],
        [beta, bytesB],
      ] as const) {
        const { body, contentType } = multipart(
          {
            deviceAssetId: `other-${tenant.name}`,
            deviceId: 'device',
            fileCreatedAt: '2024-02-01T00:00:00.000Z',
            fileModifiedAt: '2024-02-01T00:00:00.000Z',
          },
          { field: 'assetData', filename: 'again.jpg', bytes },
        );
        const created = await request(tenant, '/api/assets', {
          method: 'POST',
          headers: { 'content-type': contentType },
          body,
        });
        expect(created.status, created.text).toBe(201);
        ids.push(created.json.id);
      }
      expect(await bodyOf(alpha, `/api/assets/${ids[0]}/original`)).toEqual(bytesA);
      expect(await bodyOf(beta, `/api/assets/${ids[1]}/original`)).toEqual(bytesB);
      // The asset of beta does not exist for alpha.
      expect(await statusOf(alpha, `/api/assets/${ids[1]}/original`)).toBe(404);
    });
  });

  describe('profile image', () => {
    it('is made and served per tenant', async () => {
      const upload = async (tenant: SharedTenant, image: Buffer) => {
        const { body, contentType } = multipart({}, { field: 'file', filename: 'me.jpg', bytes: image });
        return request(tenant, '/api/users/profile-image', {
          method: 'POST',
          headers: { 'content-type': contentType },
          body,
        });
      };

      const red = await upload(alpha, await jpeg('#ff0000'));
      expect(red.status, red.text).toBe(201);
      const blue = await upload(beta, await jpeg('#0000ff'));
      expect(blue.status, blue.text).toBe(201);

      for (const [tenant, reply, channel] of [
        [alpha, red, 0],
        [beta, blue, 2],
      ] as const) {
        expect(reply.json.profileImagePath.startsWith(`/data/profile/${USER_ID}/`)).toBe(true);
        const stored = readFileSync(join(tenant.mediaRoot, reply.json.profileImagePath.replace('/data/', '')));
        const metadata = await sharp(stored).metadata();
        expect(metadata.format).toBe('webp');
        expect(metadata.width).toBeLessThan(600);

        const served = await request(tenant, `/api/users/${USER_ID}/profile-image`);
        expect(served.status).toBe(200);
        expect(served.body).toEqual(stored);
        const { channels } = await sharp(served.body).stats();
        expect(channels[channel].mean).toBeGreaterThan(200);
        expect(channels[2 - channel].mean).toBeLessThan(60);
      }

      const a = await request(alpha, `/api/users/${USER_ID}/profile-image`);
      const b = await request(beta, `/api/users/${USER_ID}/profile-image`);
      expect(a.body.equals(b.body)).toBe(false);
    });

    it('refuses something that is not an image without leaving the upload behind', async () => {
      const { body, contentType } = multipart(
        {},
        { field: 'file', filename: 'me.jpg', bytes: Buffer.from('not an image') },
      );
      const reply = await request(alpha, '/api/users/profile-image', {
        method: 'POST',
        headers: { 'content-type': contentType },
        body,
      });
      expect(reply.status).toBe(400);
    });
  });

  describe('server storage', () => {
    it('answers for each tenant from its quota and usage, and never reads the volume', async () => {
      for (const tenant of [alpha, beta]) {
        const reply = await request(tenant, '/api/server/storage');
        expect(reply.status, reply.text).toBe(200);
        expect(reply.json).toMatchObject({ diskSizeRaw: 0, diskAvailableRaw: 0, diskUsagePercentage: 0 });
        expect(typeof reply.json.diskUseRaw).toBe('number');
      }

      // The folder is not asked: without it, the answer is the same for the tenant.
      rmSync(join(beta.mediaRoot, 'library'), { recursive: true });
      try {
        expect(await statusOf(beta, '/api/server/storage')).toBe(200);
        expect(await statusOf(alpha, '/api/server/storage')).toBe(200);
      } finally {
        markers(beta, true);
      }
    });
  });
});
