/**
PixelUnion: where a shared API gets the secrets that differ per tenant.

A single-tenant server gets its secrets as environment variables of its own process. A
shared process serves many tenants and cannot hold a variable per tenant, and it must never
compute one tenant's secret from something it knows about all of them. So secrets are
fetched by tenant and name through this interface, from wherever the platform keeps them.

The implementation here reads files: `<directory>/<tenant>/<name>`. How the files get there
is not this server's business. Another store only has to implement `TenantSecrets`.

A value is never logged and never part of an error message.
*/
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isSharedApi, sharedApiSettings } from 'src/tenancy/shared-mode.js';
import { isTenantName } from 'src/tenancy/shared-settings.js';

export interface TenantSecrets {
  /** The secret, or an error when it is not there. Never an empty string, never a default. */
  get(tenant: string, name: string): Promise<string>;
}

export const SECRET_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;

export class TenantSecretError extends Error {
  constructor(name: string, options?: ErrorOptions) {
    super(`Secret "${name}" is not available for this tenant`, options);
    this.name = 'TenantSecretError';
  }
}

interface FileTenantSecretsOptions {
  /** How long a value is kept before the file is read again, so a rotated secret is picked up. */
  ttlMs?: number;
  /** Most values kept in memory. */
  maxEntries?: number;
  now?: () => number;
}

export class FileTenantSecrets implements TenantSecrets {
  private cache = new Map<string, { value: string; readAt: number }>();

  constructor(
    private directory: string | null,
    private options: FileTenantSecretsOptions = {},
  ) {}

  async get(tenant: string, name: string): Promise<string> {
    // Both become part of a path: nothing but validated names gets that far.
    if (!isTenantName(tenant) || !SECRET_NAME_PATTERN.test(name) || name.includes('..')) {
      throw new TenantSecretError(name);
    }
    if (!this.directory) {
      throw new TenantSecretError(name);
    }

    const now = (this.options.now ?? Date.now)();
    const key = `${tenant}/${name}`;
    const cached = this.cache.get(key);
    if (cached && now - cached.readAt < (this.options.ttlMs ?? 60_000)) {
      return cached.value;
    }

    let value: string;
    try {
      const contents = await readFile(join(this.directory, tenant, name), 'utf8');
      value = contents.trim();
    } catch (error) {
      this.cache.delete(key);
      throw new TenantSecretError(name, { cause: error });
    }
    if (value.length === 0) {
      this.cache.delete(key);
      throw new TenantSecretError(name);
    }

    this.cache.delete(key);
    this.cache.set(key, { value, readAt: now });
    const maxEntries = this.options.maxEntries ?? 4096;
    while (this.cache.size > maxEntries) {
      this.cache.delete(this.cache.keys().next().value as string);
    }
    return value;
  }
}

let instance: TenantSecrets | undefined;

/** The secret store of this shared API. Throws outside shared mode. */
export const tenantSecrets = (): TenantSecrets => {
  if (!isSharedApi()) {
    throw new Error('Tenant secrets are only available on a shared API');
  }
  instance ??= new FileTenantSecrets(sharedApiSettings().secretsDir);
  return instance;
};

/** Replace the store, for another backend or a test. `undefined` goes back to the files. */
export const setTenantSecrets = (secrets: TenantSecrets | undefined) => {
  instance = secrets;
};
