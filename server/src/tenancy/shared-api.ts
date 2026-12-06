import type { Provider } from '@nestjs/common';
import type { KyselyConfig } from 'kysely';
import type { Notice } from 'postgres';
import type { EnvData } from 'src/repositories/config.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { TenantActivation } from 'src/tenancy/activation/tenant-activation.js';
import { getTenantKyselyConfig } from 'src/tenancy/database/tenant-dialect.js';
import { TenantPools } from 'src/tenancy/database/tenant-pools.js';
import { DropLog } from 'src/tenancy/events/event-bus.js';
import { isSharedApi } from 'src/tenancy/shared-mode.js';
import { storageCheck } from 'src/tenancy/storage/storage-check.js';
import { TenantMediaRepository } from 'src/tenancy/storage/tenant-media.repository.js';
import { TenantStorageRepository } from 'src/tenancy/storage/tenant-storage.repository.js';
import { TenantDirectoryLifecycle } from 'src/tenancy/tenant-directory-lifecycle.js';
import { ValkeyTenantDirectory } from 'src/tenancy/tenant-directory.js';
import { TenantRegistry } from 'src/tenancy/tenant-registry.js';

/**
PixelUnion: everything a shared API process is made of, built once at start-up.

`app.module.ts` asks for this once. Outside shared mode it gets `null` and changes nothing.
In shared mode it gets the pieces that replace the process-level singletons: the tenant
registry, the per-tenant database pools and the Kysely config that dispatches over them,
plus the Nest providers that swap the tenant-aware repositories in.
*/
export interface SharedApi {
  registry: TenantRegistry;
  pools: TenantPools;
  directory: ValkeyTenantDirectory;
  kyselyConfig: KyselyConfig;
  /** Appended to the API module's providers; a later provider replaces an earlier one. */
  providers: Provider[];
}

export interface SharedApiOptions {
  env: EnvData;
  serverVersion: string;
  /** The query logger of the single-tenant Kysely config, reused as it is. */
  log: KyselyConfig['log'];
  onNotice?: (notice: Notice) => void;
}

export const createSharedApi = ({ env, serverVersion, log, onNotice }: SharedApiOptions): SharedApi | null => {
  const settings = env.puShared.api;
  // The switch is read in two ways (see shared-mode.ts). They must agree, or half the
  // process would think it has one tenant and the other half that it has many.
  if (isSharedApi() !== (settings !== null)) {
    throw new Error('Shared mode: PU_SHARED_API is not read consistently');
  }
  if (!settings) {
    return null;
  }
  // The vector extension is found once per process. With many databases behind one process
  // it must not depend on which tenant happened to be asked first.
  if (!env.database.vectorExtension) {
    throw new Error('Shared mode: DB_VECTOR_EXTENSION must be set');
  }

  // ioredis reports every failed attempt to reconnect; a few of them are enough in a log.
  const directoryErrors = new DropLog((line) => console.warn(line), 3);
  const directory = new ValkeyTenantDirectory({
    connection: {
      ...env.redis,
      ...(settings.directory.username && { username: settings.directory.username }),
      ...(settings.directory.password && { password: settings.directory.password }),
    },
    prefix: settings.directory.prefix,
    maxStaleMs: settings.directory.maxStaleSeconds * 1000,
    maxRecords: settings.maxActiveTenants,
    onConnectionError: (error) => directoryErrors.drop(`Shared mode: tenant directory connection: ${error.message}`),
    onInvalid: (name, error) => console.error(`Shared mode: the directory record of ${name} is invalid:`, error),
    onStaleChange: (stale, ageMs) =>
      stale
        ? console.error(
            `Shared mode: the tenant directory is stale (heartbeat ${ageMs === null ? 'missing' : `${Math.round(ageMs / 1000)}s old`}); refusing every tenant`,
          )
        : console.warn('Shared mode: the tenant directory is current again'),
  });

  const pools = new TenantPools({ connection: env.database.config, settings: settings.database, onNotice });

  const registry = new TenantRegistry({
    settings,
    keyPrefix: env.puShared.keyPrefix,
    serverVersion,
    directory,
  });

  // The first thing asked of a tenant: is its database there, and is it really its own.
  registry.addCheck({ name: 'database', run: (tenant) => pools.verify(tenant) });
  registry.addCheck(storageCheck);

  return {
    registry,
    pools,
    directory,
    kyselyConfig: getTenantKyselyConfig(pools, log),
    providers: [
      { provide: TenantRegistry, useValue: registry },
      { provide: ValkeyTenantDirectory, useValue: directory },
      TenantDirectoryLifecycle,
      { provide: TenantPools, useValue: pools },
      TenantActivation,
      { provide: StorageRepository, useClass: TenantStorageRepository },
      { provide: MediaRepository, useClass: TenantMediaRepository },
    ],
  };
};
