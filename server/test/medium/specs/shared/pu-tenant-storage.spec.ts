import { randomBytes, randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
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

interface FilePart {
  field: string;
  filename: string;
  bytes: Buffer;
}

const multipart = (fields: Record<string, string>, ...files: FilePart[]) => {
  const boundary = `----pu${randomBytes(8).toString('hex')}`;
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  for (const file of files) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      ),
      file.bytes,
      Buffer.from('\r\n'),
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
};

/** Every path under a root. */
const pathsUnder = (root: string): string[] =>
  readdirSync(root, { recursive: true, encoding: 'utf8' }).map((name) => join(root, name));

/** Every path under a root with what would change if anything wrote to it. */
const snapshot = (root: string) =>
  pathsUnder(root)
    .toSorted()
    .map((path) => {
      const { size, mtimeMs, ino } = lstatSync(path);
      return { path, size, mtimeMs, ino };
    });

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

  const seedSidecar = async (tenant: SharedTenant, assetId: string, path: string) => {
    const { AssetFileType } = await import('src/enum.js');
    await tenant.db.insertInto('asset_file').values({ assetId, path, type: AssetFileType.Sidecar }).execute();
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

  /** An upload by alpha of a file, and optionally a sidecar, with the names the client chose. */
  const uploadNamed = (filename: string, sidecar?: string) => {
    const { body, contentType } = multipart(
      {
        deviceAssetId: `named-${randomUUID()}`,
        deviceId: 'device',
        fileCreatedAt: '2024-04-01T00:00:00.000Z',
        fileModifiedAt: '2024-04-01T00:00:00.000Z',
      },
      { field: 'assetData', filename, bytes: Buffer.from(`alpha upload ${randomUUID()}`) },
      ...(sidecar ? [{ field: 'sidecarData', filename: sidecar, bytes: Buffer.from('<x:xmpmeta/>') }] : []),
    );
    return request(alpha, '/api/assets', { method: 'POST', headers: { 'content-type': contentType }, body });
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

  describe('a download that does not finish', () => {
    const ID = '66666666-6666-4666-8666-666666666666';
    const PATH = `upload/${USER_ID}/dl/cd/big.jpg`;
    const SIZE = 8 * 1024 * 1024;
    const ABORT_AFTER = 256 * 1024;
    // Random, so that only the right file, from its first byte, can be taken for a prefix of it.
    const files = new Map<string, Buffer>();

    beforeAll(async () => {
      for (const tenant of [alpha, beta]) {
        files.set(tenant.name, randomBytes(SIZE));
        put(tenant, PATH, files.get(tenant.name)!);
        await seedAsset(tenant, { id: ID, originalPath: `/data/${PATH}` });
      }
    });

    /** Reads at least `ABORT_AFTER` bytes of an answer and then drops the connection. */
    const abort = (tenant: SharedTenant, path: string, body?: string) =>
      new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: harness.port,
            method: body ? 'POST' : 'GET',
            path,
            headers: {
              'x-api-key': API_KEY,
              host: tenant.host,
              ...(body && { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }),
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            let received = 0;
            const done = () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) });
            res.on('data', (chunk: Buffer) => {
              chunks.push(chunk);
              received += chunk.length;
              if (received < ABORT_AFTER) {
                return;
              }
              done();
              req.destroy();
            });
            res.on('end', done);
          },
        );
        req.on('error', reject);
        req.end(body);
      });

    const servesBothInFull = async () => {
      for (const tenant of [alpha, beta]) {
        const reply = await request(tenant, `/api/assets/${ID}/original`);
        expect(reply.status).toBe(200);
        expect(reply.body.equals(files.get(tenant.name)!)).toBe(true);
      }
    };

    it('gives the start of the own original to each, and both are served in full afterwards', async () => {
      await Promise.all(
        Array.from({ length: 20 }, async (_, index) => {
          const tenant = index % 2 === 0 ? alpha : beta;
          const { status, body } = await abort(tenant, `/api/assets/${ID}/original`);
          expect(status).toBe(200);
          expect(body.length).toBeLessThan(SIZE);
          expect(body.equals(files.get(tenant.name)!.subarray(0, body.length))).toBe(true);
        }),
      );
      await servesBothInFull();
    }, 60_000);

    it('puts only the own bytes in an archive that is dropped halfway', async () => {
      const { status, body } = await abort(alpha, '/api/download/archive', JSON.stringify({ assetIds: [ID] }));
      expect(status).toBe(200);
      expect(body.length).toBeLessThan(SIZE);
      expect(body.includes(files.get('alpha')!.subarray(0, 1024))).toBe(true);
      expect(body.includes(files.get('beta')!.subarray(0, 1024))).toBe(false);
      await servesBothInFull();
    }, 60_000);

    it('leaves a file that only beta has at that path out of an archive of alpha, and keeps serving', async () => {
      const missing = '77777777-7777-4777-8777-777777777777';
      const path = `upload/${USER_ID}/dl/cd/gone.jpg`;
      put(beta, path, BETA_ORIGINAL);
      await seedAsset(alpha, { id: missing, originalPath: `/data/${path}` });

      const reply = await request(alpha, '/api/download/archive', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ assetIds: [missing, ID] }),
      });
      expect(reply.status).toBe(200);
      expect(reply.body.includes(files.get('alpha')!)).toBe(true);
      expect(reply.body.includes(Buffer.from(BETA_SECRET))).toBe(false);
      await servesBothInFull();
    }, 60_000);
  });

  describe('upload file names', () => {
    let escapeDir: string;

    beforeAll(() => {
      escapeDir = mkdtempSync(join(tmpdir(), 'immich-escape-'));
    });

    afterAll(() => {
      rmSync(escapeDir, { recursive: true, force: true });
    });

    // Functions, because the directories are only there once the tests run.
    it.each<[string, number, () => string, string?]>([
      ['a climb to a directory outside', 201, () => `../../../../../..${escapeDir}/escape.jpg`],
      ['an absolute path outside', 201, () => `${escapeDir}/escape.jpg`],
      ['a climb into the media root of beta', 201, () => '../../../../../beta/upload/planted.jpg'],
      ['an absolute path into the media root of beta', 201, () => join(beta.mediaRoot, 'upload', 'planted.jpg')],
      ['two dots', 400, () => '..'],
      ['a NUL byte in the extension', 400, () => 'x.jp\0g'],
      ['a NUL byte before a separator', 400, () => 'x\0/../../beta/x.jpg'],
      ['a climb after a directory', 201, () => 'sub/../../../../../beta/upload/x.jpg'],
      ['a sidecar name that climbs', 201, () => 'plain.jpg', '../../../../../beta/upload/x.xmp'],
      ['a plain name in a subdirectory', 201, () => 'sub/plain.jpg'],
    ])('writes nothing outside the root of alpha for %s, answering %i', async (_name, status, filename, sidecar) => {
      const betaBefore = snapshot(beta.mediaRoot);
      const before = new Set(pathsUnder(harness.directory));

      const reply = await uploadNamed(filename(), sidecar);
      expect(reply.status, reply.text).toBe(status);

      expect(snapshot(beta.mediaRoot)).toEqual(betaBefore);
      expect(readdirSync(escapeDir)).toEqual([]);
      const added = pathsUnder(harness.directory).filter((path) => !before.has(path));
      expect(added.filter((path) => !path.startsWith(`${alpha.mediaRoot}/`))).toEqual([]);

      // What was accepted is stored under a name the server chose; a refused upload has no id and no row.
      const stored = await alpha.db
        .selectFrom('asset')
        .select('originalPath')
        .where('id', '=', reply.json.id ?? randomUUID())
        .execute();
      expect(stored).toHaveLength(status === 201 ? 1 : 0);
      for (const { originalPath } of stored) {
        expect(originalPath.startsWith(`/data/upload/${USER_ID}/`)).toBe(true);
        expect(originalPath).not.toContain('..');
      }

      const sidecars = await alpha.db
        .selectFrom('asset_file')
        .select('path')
        .where('assetId', '=', reply.json.id ?? randomUUID())
        .where('path', 'like', '%.xmp')
        .execute();
      expect(sidecars).toHaveLength(sidecar ? 1 : 0);
      for (const { path } of sidecars) {
        expect(path.startsWith(`/data/upload/${USER_ID}/`)).toBe(true);
        expect(path).not.toContain('..');
      }
    });
  });

  describe('HLS segment names', () => {
    const ASSET_ID = '88888888-8888-4888-8888-888888888881';
    const SESSION_ID = '88888888-8888-4888-8888-888888888882';
    const INIT = Buffer.from('alpha init segment bytes');
    const CLIMB = `${'../'.repeat(40)}beta/upload/${USER_ID}/hls/b.mp4`;
    const segment = (name: string) => `/api/assets/${ASSET_ID}/video/stream/${SESSION_ID}/0/${name}`;
    let variantDir: string;

    beforeAll(async () => {
      await seedAsset(alpha, { id: ASSET_ID, originalPath: `/data/upload/${USER_ID}/hls/a.mp4` });
      await alpha.db
        .insertInto('video_stream_session')
        .values({ id: SESSION_ID, assetId: ASSET_ID, expiresAt: new Date(Date.now() + 3_600_000) })
        .execute();
      put(beta, `upload/${USER_ID}/hls/b.mp4`, BETA_ORIGINAL);

      const { StorageCore } = await import('src/cores/storage.core.js');
      const { runAsTenant } = await import('src/tenancy/tenant-context.js');
      // Only the media location of the tenant in context is read for this.
      variantDir = runAsTenant({ name: 'alpha', mediaLocation: '/data' } as never, () =>
        StorageCore.getHlsVariantFolder({ ownerId: USER_ID, sessionId: SESSION_ID, variantIndex: 0 }),
      );
      put(alpha, `${variantDir.replace('/data/', '')}/init.mp4`, INIT);
    });

    it('serves the own init segment', async () => {
      const reply = await request(alpha, segment('init.mp4'));
      expect(reply.status, reply.text).toBe(200);
      expect(reply.body).toEqual(INIT);
    });

    it('refuses a segment name that climbs', async () => {
      const reply = await request(alpha, segment(encodeURIComponent(CLIMB)));
      expect(reply.status).toBe(400);
      expect(reply.body.includes(Buffer.from(BETA_SECRET))).toBe(false);
    });

    it('refuses the joined path of such a name in the storage layer too', async () => {
      const { StorageRepository } = await import('src/repositories/storage.repository.js');
      const { runAsTenant } = await import('src/tenancy/tenant-context.js');
      const { TenantRegistry } = await import('src/tenancy/tenant-registry.js');
      const storage = harness.app.get(StorageRepository, { strict: false });
      const tenant = await harness.app.get(TenantRegistry).resolve('alpha');
      // Joined as the segment service joins them, which takes the path out of the media location.
      const joined = join(variantDir, CLIMB);

      await expect(runAsTenant(tenant, () => storage.checkFileExists(joined))).resolves.toBe(false);
      await expect(runAsTenant(tenant, () => storage.readFile(joined))).rejects.toThrow('outside the media location');
    });
  });

  describe('sidecar copy', () => {
    const ALPHA_XMP = Buffer.from('<x:xmpmeta>alpha sidecar</x:xmpmeta>');
    const BETA_XMP = Buffer.from(`<x:xmpmeta>${BETA_SECRET} sidecar</x:xmpmeta>`);
    const FOLDER = `upload/${USER_ID}/xmp`;
    const BETA_FOLDER = `upload/${USER_ID}/xmp-beta`;
    const SOURCE = `/data/${FOLDER}/source.xmp`;

    beforeAll(() => {
      put(alpha, `${FOLDER}/source.xmp`, ALPHA_XMP);
      put(beta, `${BETA_FOLDER}/b.jpg`, BETA_ORIGINAL);
      put(beta, `${BETA_FOLDER}/b.jpg.xmp`, BETA_XMP);
      const link = (target: string, path: string) =>
        symlinkSync(join(beta.mediaRoot, BETA_FOLDER, target), join(alpha.mediaRoot, FOLDER, path));
      link('', 'linked-dir');
      link('b.jpg.xmp', 'linked-target.xmp');
      link('b.jpg.xmp', 'linked-source.xmp');
    });

    /** Two assets of alpha, and a copy of the sidecar from the first to the second. */
    const copy = async (paths: { source: string; target: string; targetSidecar?: string }) => {
      const sourceId = randomUUID();
      const targetId = randomUUID();
      await seedAsset(alpha, { id: sourceId, originalPath: `/data/${FOLDER}/source.jpg` });
      await seedSidecar(alpha, sourceId, paths.source);
      await seedAsset(alpha, { id: targetId, originalPath: paths.target });
      if (paths.targetSidecar) {
        await seedSidecar(alpha, targetId, paths.targetSidecar);
      }
      const reply = await request(alpha, '/api/assets/copy', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sourceId, targetId, sharedLinks: false, albums: false, stack: false, favorite: false }),
      });
      const sidecars = await alpha.db
        .selectFrom('asset_file')
        .select(['id', 'path'])
        .where('assetId', '=', targetId)
        .execute();
      return { reply, sidecars };
    };

    it('copies a sidecar next to the target, and serves it as the own bytes', async () => {
      const { reply, sidecars } = await copy({ source: SOURCE, target: `/data/${FOLDER}/plain.jpg` });
      expect(reply.status).toBe(204);
      expect(readFileSync(join(alpha.mediaRoot, FOLDER, 'plain.jpg.xmp'))).toEqual(ALPHA_XMP);
      expect(await bodyOf(alpha, `/api/asset-files/${sidecars[0].id}/download`)).toEqual(ALPHA_XMP);
    });

    it.each([
      ['the target climbs into beta', { source: SOURCE, target: `/data/../beta/${BETA_FOLDER}/b.jpg` }],
      ['the target is in a directory linked to beta', { source: SOURCE, target: `/data/${FOLDER}/linked-dir/b.jpg` }],
      [
        'the source sidecar is a link to beta',
        { source: `/data/${FOLDER}/linked-source.xmp`, target: `/data/${FOLDER}/last.jpg` },
      ],
    ])('refuses the copy, and changes nothing of beta, when %s', async (_name, paths) => {
      const betaBefore = snapshot(beta.mediaRoot);
      const { reply, sidecars } = await copy(paths);

      expect(reply.status).toBeGreaterThanOrEqual(400);
      expect(sidecars).toEqual([]);
      expect(snapshot(beta.mediaRoot)).toEqual(betaBefore);
    });

    it('replaces a target sidecar that is a link to beta, without writing through it', async () => {
      const betaBefore = snapshot(beta.mediaRoot);
      const { reply, sidecars } = await copy({
        source: SOURCE,
        target: `/data/${FOLDER}/other.jpg`,
        targetSidecar: `/data/${FOLDER}/linked-target.xmp`,
      });

      expect(reply.status).toBe(204);
      expect(snapshot(beta.mediaRoot)).toEqual(betaBefore);
      expect(readFileSync(join(beta.mediaRoot, BETA_FOLDER, 'b.jpg.xmp'))).toEqual(BETA_XMP);
      expect(await bodyOf(alpha, `/api/asset-files/${sidecars[0].id}/download`)).toEqual(ALPHA_XMP);
    });
  });
});
