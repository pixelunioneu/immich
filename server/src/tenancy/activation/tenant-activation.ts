import { Injectable } from '@nestjs/common';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { SystemMetadataKey } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { TenantRegistry } from 'src/tenancy/tenant-registry.js';
import type { Tenant } from 'src/tenancy/tenant.js';
import { getConfig } from 'src/utils/config.js';

/**
PixelUnion: what a single-tenant server checks about its database when it starts, done per
tenant when a shared API first serves it.

A single-tenant server migrates its database at boot and rewrites stored paths when its
media location changes. A shared API does neither: it changes nothing in a tenant's database
on its own. It only looks, and refuses the tenant when what it finds is not what this build
and this configuration expect. Bringing a tenant in line is the job of whatever rolls out
the tenant's version (its worker, or a migration step before it).

- `schema`: the migrations applied to the tenant's database are exactly the ones this build
  ships. One more or one less and the queries of this build are not safe to run.
- `media-location`: the paths stored in the tenant's database carry the media location this
  process translates. Otherwise every file would be refused as outside it.
- `config`: the tenant's config can be built, which includes its secrets being there. A
  tenant without them is refused here instead of failing on every request.
- vector probes: not a refusal. Reads how the tenant's vector indexes are built so searches
  use a fitting probe count; on failure the defaults stay.
*/

const MIGRATIONS_FOLDER = join(import.meta.dirname, '..', '..', 'schema', 'migrations');

/** The migration names this build ships: file names without the extension, like Kysely's file provider. */
export const shippedMigrations = async (folder = MIGRATIONS_FOLDER): Promise<string[]> => {
  const files = await readdir(folder);
  return files
    .filter((file) => /\.(?:ts|js|mjs|mts)$/.test(file) && !/\.d\.[cm]?ts$/.test(file))
    .map((file) => file.slice(0, file.lastIndexOf('.')))
    .toSorted();
};

export const compareMigrations = (shipped: string[], applied: string[]) => {
  const shippedSet = new Set(shipped);
  const appliedSet = new Set(applied);
  return {
    missing: shipped.filter((name) => !appliedSet.has(name)),
    unknown: applied.filter((name) => !shippedSet.has(name)),
  };
};

@Injectable()
export class TenantActivation {
  private shipped?: Promise<string[]>;

  constructor(
    registry: TenantRegistry,
    private databaseRepository: DatabaseRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    private assetRepository: AssetRepository,
    private configRepository: ConfigRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(TenantActivation.name);
    registry.addCheck({ name: 'schema', run: () => this.checkSchema() });
    registry.addCheck({ name: 'media-location', run: (tenant) => this.checkMediaLocation(tenant) });
    registry.addCheck({ name: 'config', run: () => this.checkConfig() });
    registry.addCheck({ name: 'vector-probes', run: (tenant) => this.loadVectorProbes(tenant) });
  }

  private async checkSchema(): Promise<void> {
    this.shipped ??= shippedMigrations();
    const shipped = await this.shipped;
    const applied = await this.databaseRepository.getMigrations();
    const { missing, unknown } = compareMigrations(
      shipped,
      applied.map(({ name }) => name),
    );
    if (missing.length > 0 || unknown.length > 0) {
      throw new Error(
        `The database schema is not the one of this build (${missing.length} migrations not applied, ${unknown.length} not known here)`,
      );
    }
  }

  private async checkConfig(): Promise<void> {
    await getConfig(
      { configRepo: this.configRepository, metadataRepo: this.systemMetadataRepository, logger: this.logger },
      { withCache: true },
    );
  }

  private async checkMediaLocation(tenant: Tenant): Promise<void> {
    const saved = await this.systemMetadataRepository.get(SystemMetadataKey.MediaLocation);
    if (saved?.location) {
      if (saved.location !== tenant.mediaLocation) {
        throw new Error('The stored media location is not the one this process serves');
      }
      return;
    }

    // Nothing recorded yet. That is fine for a tenant without files; with files, the paths decide.
    const samples = await this.assetRepository.getFileSamples();
    if (samples.some(({ path }) => !path.startsWith(`${tenant.mediaLocation}/`))) {
      throw new Error('Stored paths do not carry the media location this process serves');
    }
  }

  private async loadVectorProbes(tenant: Tenant): Promise<void> {
    try {
      await this.databaseRepository.loadVectorProbes();
    } catch (error) {
      this.logger.warn(`Could not read the vector index layout of tenant ${tenant.name}, using defaults: ${error}`);
    }
  }
}
