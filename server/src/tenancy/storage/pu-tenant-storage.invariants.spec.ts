import { describe, expect, it, vi } from 'vitest';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { membersOf, notOverridden } from 'src/tenancy/storage/pu-test-members.js';
import { TenantStorageRepository } from 'src/tenancy/storage/tenant-storage.repository.js';

/**
PixelUnion: the storage repository of a shared API replaces every method of the original.

The original reads and writes the host with whatever path it is given. A method that the
tenant-aware one forgot to replace would do exactly that, silently, with a stored path. So when
upstream adds a method to `StorageRepository`, this fails until it is either replaced or put on
the list below with a reason. The list must not hold anything that is not needed.
*/
const ALLOWED: Record<string, string> = {
  createGzip: 'takes no path: compresses a stream that is handed to it',
  createGunzip: 'takes no path: decompresses a stream that is handed to it',
  asGlob: 'private helper of crawl and walk, which both refuse on a shared API',
};

const logger = { setContext: vi.fn() } as unknown as LoggingRepository;

describe('TenantStorageRepository covers StorageRepository', () => {
  const base = new StorageRepository(logger);
  const tenant = new TenantStorageRepository(logger);

  it('replaces every method, or says why not', () => {
    const missing = notOverridden(base, tenant).filter((name) => !(name in ALLOWED));
    expect(missing, `StorageRepository members the tenant-aware one does not replace: ${missing.join(', ')}`).toEqual(
      [],
    );
  });

  it('keeps a list that is exactly what is needed', () => {
    const unused = notOverridden(base, tenant);
    const stale = Object.keys(ALLOWED).filter((name) => !unused.includes(name));
    expect(stale, `Allowed, but it does not exist or is replaced after all: ${stale.join(', ')}`).toEqual([]);
  });

  it('sees every kind of member: methods and function properties', () => {
    const names = membersOf(base);
    for (const name of ['realpath', 'createZipStream', 'watchDir', 'asGlob', 'walk', 'unlinkDir']) {
      expect(names.has(name), name).toBe(true);
    }
  });

  it('would notice a method that was added upstream', () => {
    class Upstream extends StorageRepository {
      symlink(_target: string, _path: string) {
        return Promise.resolve();
      }
    }
    const grown = new Upstream(logger);
    expect(notOverridden(grown, tenant)).toContain('symlink');
  });

  it('would notice a property that is not replaced', () => {
    const extended = new StorageRepository(logger) as StorageRepository & { chmodAll: () => void };
    extended.chmodAll = () => {};
    const reading = new TenantStorageRepository(logger) as TenantStorageRepository & { chmodAll: () => void };
    reading.chmodAll = extended.chmodAll;
    expect(notOverridden(extended, reading)).toContain('chmodAll');
  });
});
