import type { StorageRepository } from 'src/repositories/storage.repository.js';

/**
PixelUnion: the storage repository of a shared API before path translation is in place.

Stored paths carry the prefix a tenant's worker mounts, which is not where the files are on
a shared host. Using them untranslated would read and write the host's own file system, so
until the translating repository replaces this one, every file operation is an error.
*/
const LIFECYCLE = new Set([
  'then',
  'onModuleInit',
  'onApplicationBootstrap',
  'onModuleDestroy',
  'beforeApplicationShutdown',
  'onApplicationShutdown',
]);

export const closedStorageRepository = (): StorageRepository =>
  new Proxy({} as StorageRepository, {
    get: (_target, property) => {
      if (typeof property === 'symbol' || LIFECYCLE.has(property)) {
        return;
      }
      return () => {
        throw new Error(`File storage is not available on a shared API (${property})`);
      };
    },
  });
