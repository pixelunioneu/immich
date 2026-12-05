import { HttpException } from '@nestjs/common';
import express from 'express';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http, { type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CacheControl } from 'src/enum.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import { runAsTenant } from 'src/tenancy/tenant-context.js';
import type { Tenant } from 'src/tenancy/tenant.js';
import { sendFile, type ImmichFileResponse } from 'src/utils/file.js';

/**
PixelUnion: sendFile on a shared API opens the file through ContainedFs and lets Express send it
from the descriptor, so ranges, HEAD and conditional requests behave as they do on a plain path.
*/

const openDescriptors = () => readdirSync(process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd').length;
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

const logger = { setContext: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), verbose: vi.fn() };

const abortHalfWay = (port: number) =>
  new Promise<void>((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/file', agent: false }, (res) => {
      res.once('data', () => {
        req.destroy();
        resolve();
      });
    });
    req.on('error', () => {});
    req.end();
  });

const BODY = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: Buffer };

describe('sendFile', () => {
  let base: string;
  let alpha: Tenant;
  let beta: Tenant;
  let server: Server;
  let port: number;
  let current: 'alpha' | 'beta' | undefined;
  let file: Partial<ImmichFileResponse>;

  beforeAll(async () => {
    const app = express();
    app.get('/file', (req, res, next) => {
      const run = () =>
        sendFile(
          res,
          next,
          () =>
            ({ contentType: 'image/jpeg', cacheControl: CacheControl.PrivateWithCache, ...file }) as ImmichFileResponse,
          logger as unknown as LoggingRepository,
        );
      const tenant = current === 'alpha' ? alpha : current === 'beta' ? beta : undefined;
      void (tenant ? runAsTenant(tenant, run) : run());
    });
    app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(error instanceof HttpException ? error.getStatus() : 500).end();
    });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'pu-send-file-'));
    for (const [name, content] of [
      ['alpha', BODY],
      ['beta', Buffer.from('BETA'.repeat(10))],
    ] as const) {
      mkdirSync(join(base, name, 'upload'), { recursive: true });
      writeFileSync(join(base, name, 'upload', 'a.jpg'), content);
    }
    alpha = { name: 'alpha', mediaRoot: join(base, 'alpha'), mediaLocation: '/data' } as Tenant;
    beta = { name: 'beta', mediaRoot: join(base, 'beta'), mediaLocation: '/data' } as Tenant;
    file = { path: '/data/upload/a.jpg' };
    process.env.PU_SHARED_API = 'true';
    current = 'alpha';
  });

  afterEach(() => {
    delete process.env.PU_SHARED_API;
    rmSync(base, { recursive: true, force: true });
  });

  const get = (headers: Record<string, string> = {}, method = 'GET') =>
    new Promise<Reply>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/file', method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });

  const statusOf = (headers: Record<string, string> = {}, method = 'GET') =>
    get(headers, method).then((reply) => reply.status);
  const bodyOf = () => get().then((reply) => reply.body);

  describe('on a shared API', () => {
    it('sends the file of the tenant, with its headers', async () => {
      const reply = await get();
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual(BODY);
      expect(reply.headers['content-type']).toBe('image/jpeg');
      expect(reply.headers['content-length']).toBe(String(BODY.length));
      expect(reply.headers['accept-ranges']).toBe('bytes');
      expect(reply.headers['cache-control']).toContain('private');
      expect(reply.headers.etag).toBeTruthy();
      expect(reply.headers['last-modified']).toBeTruthy();
    });

    it('gives each tenant its own bytes for the same stored path', async () => {
      current = 'beta';
      expect(await bodyOf()).toEqual(Buffer.from('BETA'.repeat(10)));
      current = 'alpha';
      expect(await bodyOf()).toEqual(BODY);
    });

    it('answers a range request with 206 and the right bytes', async () => {
      const reply = await get({ range: 'bytes=10-19' });
      expect(reply.status).toBe(206);
      expect(reply.body.toString()).toBe('abcdefghij');
      expect(reply.headers['content-range']).toBe(`bytes 10-19/${BODY.length}`);
      expect(reply.headers['content-length']).toBe('10');
    });

    it('answers an open ended and a suffix range', async () => {
      const open = await get({ range: 'bytes=30-' });
      expect(open.status).toBe(206);
      expect(open.body.toString()).toBe('uvwxyz');
      const suffix = await get({ range: 'bytes=-4' });
      expect(suffix.status).toBe(206);
      expect(suffix.body.toString()).toBe('wxyz');
    });

    it('treats a range beyond the file like a plain path does: the error handling answers 404', async () => {
      const reply = await get({ range: 'bytes=100-200' });
      expect(reply.status).toBe(404);
    });

    it('answers HEAD with the headers and no body', async () => {
      const reply = await get({}, 'HEAD');
      expect(reply.status).toBe(200);
      expect(reply.body.length).toBe(0);
      expect(reply.headers['content-length']).toBe(String(BODY.length));
      expect(reply.headers['content-type']).toBe('image/jpeg');
    });

    it('answers a conditional request with 304', async () => {
      const first = await get();
      const reply = await get({ 'if-none-match': first.headers.etag! });
      expect(reply.status).toBe(304);
      expect(reply.body.length).toBe(0);
      const modified = await get({ 'if-modified-since': first.headers['last-modified']! });
      expect(modified.status).toBe(304);
    });

    it('answers 404 for a file that is not there', async () => {
      file = { path: '/data/upload/absent.jpg' };
      expect(await statusOf()).toBe(404);
      expect(await statusOf({}, 'HEAD')).toBe(404);
    });

    it("answers 404 for a path that is not the tenant's, whatever it points at", async () => {
      symlinkSync(join(base, 'beta', 'upload', 'a.jpg'), join(base, 'alpha', 'upload', 'link.jpg'));
      symlinkSync(join(base, 'beta', 'upload'), join(base, 'alpha', 'linked'));
      for (const path of [
        '/data/upload/link.jpg',
        '/data/linked/a.jpg',
        join(base, 'beta', 'upload', 'a.jpg'),
        '/data/../beta/upload/a.jpg',
        '/data/upload',
      ]) {
        file = { path };
        const reply = await get();
        expect(reply.status, path).toBe(404);
        expect(reply.body.toString()).not.toContain('BETA');
      }
    });

    it('answers 404 without a tenant, and never reads the host', async () => {
      current = undefined;
      file = { path: join(base, 'alpha', 'upload', 'a.jpg') };
      expect(await statusOf()).toBe(404);
      file = { path: '/data/upload/a.jpg' };
      expect(await statusOf()).toBe(404);
    });

    it('does not leak descriptors, for finished, ranged, missing and refused requests', async () => {
      symlinkSync(join(base, 'beta', 'upload'), join(base, 'alpha', 'linked'));
      await get();
      await settle();
      const before = openDescriptors();
      for (let round = 0; round < 25; round++) {
        file = { path: '/data/upload/a.jpg' };
        await get();
        await get({ range: 'bytes=3-8' });
        await get({}, 'HEAD');
        file = { path: '/data/upload/absent.jpg' };
        await get();
        file = { path: '/data/linked/a.jpg' };
        await get();
      }
      await settle();
      expect(openDescriptors()).toBe(before);
    });

    it.each(['shared', 'plain'])('closes the file when the client goes away half way (%s)', async (mode) => {
      if (mode === 'plain') {
        delete process.env.PU_SHARED_API;
        current = undefined;
      }
      const big = Buffer.alloc(8 * 1024 * 1024, 7);
      writeFileSync(join(base, 'alpha', 'upload', 'big.jpg'), big);
      file = { path: mode === 'plain' ? join(base, 'alpha', 'upload', 'big.jpg') : '/data/upload/big.jpg' };
      await abortHalfWay(port);
      await settle(300);
      const before = openDescriptors();
      for (let round = 0; round < 10; round++) {
        await abortHalfWay(port);
      }
      await settle(500);
      expect(openDescriptors()).toBe(before);
    });
  });

  describe('without the flag', () => {
    beforeEach(() => {
      delete process.env.PU_SHARED_API;
      current = undefined;
    });

    it('sends the path as it is, from the host', async () => {
      file = { path: join(base, 'alpha', 'upload', 'a.jpg') };
      const reply = await get({ range: 'bytes=0-4' });
      expect(reply.status).toBe(206);
      expect(reply.body.toString()).toBe('01234');
    });

    it('answers 404 for a stored path that is not on the host', async () => {
      file = { path: '/data/upload/a.jpg' };
      expect(await statusOf()).toBe(404);
    });
  });
});
