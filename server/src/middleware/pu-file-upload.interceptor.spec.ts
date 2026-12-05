import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileUploadInterceptor } from 'src/middleware/file-upload.interceptor.js';
import { peekTenant, runAsTenant, setRequestTenant } from 'src/tenancy/tenant-context.js';
import type { Tenant } from 'src/tenancy/tenant.js';

/**
PixelUnion: multer calls the interceptor back from stream events, outside the async context of
the request. On a shared API each callback must run as the tenant of the request, taken from
the request itself, also when the context it is called in belongs to somebody else.
*/

const alpha = { name: 'alpha', mediaRoot: '/x/alpha', mediaLocation: '/data' } as Tenant;
const beta = { name: 'beta', mediaRoot: '/x/beta', mediaLocation: '/data' } as Tenant;

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

const requestOf = (tenant?: Tenant) => {
  const request = Object.assign(new EventEmitter(), { user: { user: { id: 'u' } }, body: {} });
  if (tenant) {
    setRequestTenant(request, tenant);
  }
  return request;
};

const fileOf = () =>
  ({
    fieldname: 'assetData',
    originalname: 'a.jpg',
    stream: Readable.from([Buffer.from('bytes')]),
  }) as unknown as Express.Multer.File;

describe('FileUploadInterceptor in the context of a tenant', () => {
  let seen: Record<string, (string | undefined)[]>;
  let interceptor: any;
  const logger = { setContext: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() };

  const note = (where: string) => {
    (seen[where] ??= []).push(peekTenant()?.name);
  };

  beforeEach(() => {
    seen = {};
    const assetService = {
      canUploadFile: vi.fn(() => {
        note('canUploadFile');
        return true;
      }),
      getUploadFolder: vi.fn(() => {
        note('getUploadFolder');
        return '/data/upload/ab/cd';
      }),
      getUploadFilename: vi.fn(() => 'a.jpg'),
      onUploadError: vi.fn(async () => {
        note('onUploadError');
        await settle();
      }),
    };
    const storage = {
      createWriteStream: vi.fn(() => {
        note('createWriteStream');
        return new PassThrough();
      }),
      unlink: vi.fn(async () => {
        note('unlink');
        await settle();
      }),
    };
    interceptor = new FileUploadInterceptor({} as never, assetService as never, storage as never, logger as never);
  });

  afterEach(() => {
    delete process.env.PU_SHARED_API;
  });

  describe('on a shared API', () => {
    beforeEach(() => {
      process.env.PU_SHARED_API = 'true';
    });

    it('runs the file filter, the file handler, the remover and the error handler as the tenant of the request', async () => {
      // Called from nowhere: no context at all, as a stream event would.
      const request = requestOf(alpha);
      expect(peekTenant()).toBeUndefined();

      interceptor.fileFilter(request, fileOf(), vi.fn());
      interceptor.handleFile(request, fileOf(), vi.fn());
      await new Promise<void>((resolve) =>
        interceptor.removeFile(request, { path: '/data/upload/a.jpg' }, () => resolve()),
      );
      request.emit('error', new Error('boom'));
      await settle();

      expect(seen).toEqual({
        canUploadFile: ['alpha'],
        getUploadFolder: ['alpha'],
        createWriteStream: ['alpha'],
        unlink: ['alpha'],
        onUploadError: ['alpha'],
      });
    });

    it('takes the tenant from the request, not from the context that happens to be active', () => {
      const request = requestOf(beta);
      // The context of another request on the same connection is active: switching is refused, and is reported.
      const callback = vi.fn();
      runAsTenant(alpha, () => interceptor.handleFile(request, fileOf(), callback));
      expect(callback).toHaveBeenCalledWith(expect.objectContaining({ name: 'TenantSwitchError' }));
      expect(seen.createWriteStream).toBeUndefined();
    });

    it('refuses an upload for a request that has no tenant', () => {
      const callback = vi.fn();
      interceptor.handleFile(requestOf(), fileOf(), callback);
      expect(callback).toHaveBeenCalledWith(expect.objectContaining({ name: 'NoTenantContextError' }));
      expect(seen.createWriteStream).toBeUndefined();
    });

    it('reports a request without tenant to the remover, and does not throw out of the error handler', () => {
      const removed = vi.fn();
      expect(() => interceptor.removeFile(requestOf(), { path: '/data/upload/a.jpg' }, removed)).not.toThrow();
      expect(removed).toHaveBeenCalledWith(expect.objectContaining({ name: 'NoTenantContextError' }));
      expect(seen.unlink).toBeUndefined();

      const request = requestOf();
      interceptor.handleFile(request, fileOf(), vi.fn());
      expect(() => request.emit('error', new Error('boom'))).not.toThrow();
      expect(logger.error).toHaveBeenCalled();
      expect(seen.onUploadError).toBeUndefined();

      const switched = requestOf(beta);
      const again = vi.fn();
      runAsTenant(alpha, () => interceptor.removeFile(switched, { path: '/x' }, again));
      expect(again).toHaveBeenCalledWith(expect.objectContaining({ name: 'TenantSwitchError' }));
      interceptor.handleFile(switched, fileOf(), vi.fn());
      expect(() => runAsTenant(alpha, () => switched.emit('error', new Error('boom')))).not.toThrow();
    });

    it('reports a request without tenant to the file filter instead of deciding', () => {
      const callback = vi.fn();
      interceptor.fileFilter(requestOf(), fileOf(), callback);
      expect(callback).toHaveBeenCalledWith(expect.objectContaining({ name: 'NoTenantContextError' }));
    });
  });

  describe('without the flag', () => {
    it('does not look for a tenant', async () => {
      const request = requestOf();
      const filter = vi.fn();
      interceptor.fileFilter(request, fileOf(), filter);
      interceptor.handleFile(request, fileOf(), vi.fn());
      await new Promise<void>((resolve) => interceptor.removeFile(request, { path: '/x' }, () => resolve()));
      request.emit('error', new Error('boom'));
      await settle();

      expect(filter).toHaveBeenCalledWith(null, true);
      expect(seen).toEqual({
        canUploadFile: [undefined],
        getUploadFolder: [undefined],
        createWriteStream: [undefined],
        unlink: [undefined],
        onUploadError: [undefined],
      });
    });
  });
});
