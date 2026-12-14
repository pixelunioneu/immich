import { realpath, stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { SharedApiSettings, fillTemplate, isTenantName, tenantKeyPrefix } from 'src/tenancy/shared-settings.js';
import { runAsTenant } from 'src/tenancy/tenant-context.js';
import type { TenantDirectory } from 'src/tenancy/tenant-directory.js';
import type { Tenant, TenantRecord } from 'src/tenancy/tenant.js';

/**
PixelUnion: decides whether this process serves a tenant, and prepares it.

A single-tenant server does its checks once, at boot: is the database there, is the storage
mounted, is the schema the one this code expects. A shared server has no tenant at boot, so
the same questions are asked per tenant, the first time a request for it arrives. That is
activation. A tenant that fails any check is refused; it is never served half-checked.
*/

/** What Postgres keeps of a database or role name. */
const MAX_IDENTIFIER_BYTES = 63;

/** The directory of a root template before its first placeholder: `/srv/{tenant}` gives `/srv`. */
const fixedDirectory = (template: string): string => {
  const front = template.slice(0, template.indexOf('{'));
  return posix.dirname(front.endsWith('/') ? `${front}x` : front);
};

export class TenantRefusedError extends Error {
  constructor(
    /** HTTP status the refusal maps to. */
    public status: 404 | 421 | 503,
    /** Short and stable, for logs. Never sent to the client. */
    public reason: string,
    options?: ErrorOptions,
  ) {
    super(`Tenant refused: ${reason}`, options);
    this.name = 'TenantRefusedError';
  }
}

/** A check that must pass before a tenant is served. Runs inside the tenant's context. */
export interface ActivationCheck {
  name: string;
  run(tenant: Tenant): Promise<void>;
}

export interface TenantRegistryOptions {
  settings: SharedApiSettings;
  keyPrefix: string;
  /** The version of this server build; a tenant on another version is refused. */
  serverVersion: string;
  directory: TenantDirectory;
  /** How long a refusal is remembered, so a broken tenant is not re-checked on every request. */
  refusalTtlMs?: number;
  /** Test seam for the storage checks. */
  fs?: { realpath: (path: string) => Promise<string>; isDirectory: (path: string) => Promise<boolean> };
}

/**
The refusals that say a tenant is not this process's to serve any more, as against a check that
failed for a moment. Only these close a tenant's open sockets.
*/
const NOT_SERVABLE = new Set(['unknown', 'not_active', 'other_cell', 'other_version']);

export type RefusedListener = (name: string, reason: string) => void;

type Entry = { record: TenantRecord; tenant: Promise<Tenant>; refusedUntil?: number };

const defaultFs = {
  realpath: (path: string) => realpath(path),
  isDirectory: async (path: string) => {
    const stats = await stat(path);
    return stats.isDirectory();
  },
};

export class TenantRegistry {
  private entries = new Map<string, Entry>();
  private checks: ActivationCheck[] = [];
  private refusedListeners = new Set<RefusedListener>();

  constructor(private options: TenantRegistryOptions) {}

  addCheck(check: ActivationCheck) {
    this.checks.push(check);
  }

  /**
  Calls `listener` every time a tenant is refused because it is no longer this process's to
  serve (removed, not serving, another cell or version). Returns the way to stop listening.
  */
  onRefused(listener: RefusedListener): () => void {
    this.refusedListeners.add(listener);
    return () => {
      this.refusedListeners.delete(listener);
    };
  }

  /**
  The tenant for a validated name, activated. Throws {@link TenantRefusedError} for a tenant
  this process does not serve, for whatever reason.
  */
  async resolve(name: string): Promise<Tenant> {
    try {
      return await this.lookup(name);
    } catch (error) {
      if (error instanceof TenantRefusedError && NOT_SERVABLE.has(error.reason)) {
        for (const listener of this.refusedListeners) {
          try {
            listener(name, error.reason);
          } catch {
            // a listener must not change the answer
          }
        }
      }
      throw error;
    }
  }

  private async lookup(name: string): Promise<Tenant> {
    if (!isTenantName(name)) {
      throw new TenantRefusedError(404, 'invalid_name');
    }

    // Read on every request: a tenant that was suspended or moved a moment ago is refused
    // now, not when some cache expires. A directory that cannot answer refuses everyone.
    let record: TenantRecord | undefined;
    try {
      record = await this.options.directory.get(name);
    } catch (error) {
      throw new TenantRefusedError(503, 'directory_unavailable', { cause: error });
    }
    if (!record) {
      this.entries.delete(name);
      throw new TenantRefusedError(404, 'unknown');
    }

    const existing = this.entries.get(name);
    if (existing && existing.record === record) {
      if (existing.refusedUntil !== undefined && existing.refusedUntil <= Date.now()) {
        this.entries.delete(name);
      } else {
        this.touch(name, existing);
        return existing.tenant;
      }
    }

    const entry: Entry = { record, tenant: this.activate(record) };
    // A refusal is kept briefly and then retried from scratch; a success is kept until the
    // record changes or the tenant falls out of the cache.
    entry.tenant.catch(() => {
      entry.refusedUntil = Date.now() + (this.options.refusalTtlMs ?? 2000);
    });
    this.entries.set(name, entry);
    this.trim();
    return entry.tenant;
  }

  private async activate(record: TenantRecord): Promise<Tenant> {
    const { settings, keyPrefix, serverVersion } = this.options;
    const fs = this.options.fs ?? defaultFs;

    // First, because it depends on the name and the templates alone: a tenant that can never pass
    // should not cost a storage check per request. Postgres cuts an identifier at 63 bytes without a word, and two long names could meet there.
    const database = fillTemplate(settings.database.nameTemplate, { tenant: record.name });
    const role = fillTemplate(settings.database.roleTemplate, { tenant: record.name });
    if (Buffer.byteLength(database) > MAX_IDENTIFIER_BYTES || Buffer.byteLength(role) > MAX_IDENTIFIER_BYTES) {
      throw new TenantRefusedError(503, 'identifier_too_long');
    }

    if (!settings.servingStatuses.has(record.status)) {
      throw new TenantRefusedError(503, 'not_active');
    }
    if (record.storageServer !== settings.cell) {
      throw new TenantRefusedError(421, 'other_cell');
    }
    if (record.version !== serverVersion) {
      throw new TenantRefusedError(421, 'other_version');
    }

    const expectedRoot = fillTemplate(settings.storage.rootTemplate, {
      tenant: record.name,
      storageServer: record.storageServer,
    });

    let mediaRoot: string;
    try {
      // What the tenant's name and cell lead to must be the directory itself and not a link to
      // somewhere else, so the real path has to be the expected one. The fixed front of the
      // template is the operator's own and may be a link; everything after it may not.
      const fixed = fixedDirectory(settings.storage.rootTemplate);
      const expectedReal = posix.join(await fs.realpath(fixed), posix.relative(fixed, expectedRoot));
      mediaRoot = await fs.realpath(expectedRoot);
      if (mediaRoot !== expectedReal) {
        throw new Error('the media root is a symbolic link, or sits behind one');
      }
      if (!(await fs.isDirectory(mediaRoot))) {
        throw new Error('not a directory');
      }
    } catch (error) {
      throw new TenantRefusedError(503, 'storage_unavailable', { cause: error });
    }

    const tenant: Tenant = Object.freeze({
      name: record.name,
      record,
      database,
      role,
      mediaRoot,
      mediaLocation: settings.storage.mediaLocation,
      keyPrefix: tenantKeyPrefix(keyPrefix, record.name),
      externalDomain: `https://${record.name}.${settings.baseDomain}`,
    });

    for (const check of this.checks) {
      try {
        await runAsTenant(tenant, () => check.run(tenant));
      } catch (error) {
        if (error instanceof TenantRefusedError) {
          throw error;
        }
        throw new TenantRefusedError(503, `check_failed:${check.name}`, { cause: error });
      }
    }

    return tenant;
  }

  private touch(name: string, entry: Entry) {
    this.entries.delete(name);
    this.entries.set(name, entry);
  }

  private trim() {
    const { maxActiveTenants } = this.options.settings;
    while (this.entries.size > maxActiveTenants) {
      const oldest = this.entries.keys().next();
      if (oldest.done) {
        return;
      }
      this.entries.delete(oldest.value);
    }
  }
}
