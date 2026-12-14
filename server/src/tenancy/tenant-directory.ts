import { Redis, type RedisOptions } from 'ioredis';
import { createHash } from 'node:crypto';
import z from 'zod';
import { isTenantName } from 'src/tenancy/shared-settings.js';
import type { TenantRecord } from 'src/tenancy/tenant.js';

/**
PixelUnion: where a shared API learns which tenants exist.

`get` is called on every request. An unknown name is `undefined`, never a guess. When the
directory cannot answer, or its answer may be out of date, `get` throws
{@link TenantDirectoryUnavailableError} and the tenant is refused.
*/
export interface TenantDirectory {
  get(name: string): Promise<TenantRecord | undefined>;
}

export class TenantDirectoryUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(`Tenant directory unavailable: ${message}`, options);
    this.name = 'TenantDirectoryUnavailableError';
  }
}

/**
One tenant's record as the directory stores it. A record without a storage server or a version
is kept, and refused when it is resolved: it belongs to no cell and no build.
*/
export const RecordSchema = z.object({
  status: z.string().min(1),
  storageServer: z.string().min(1).optional(),
  version: z.string().min(1).optional(),
  quotaGb: z.number().nonnegative().nullable().default(null),
});

export const parseTenantRecord = (name: string, json: string): TenantRecord => {
  if (!isTenantName(name)) {
    throw new Error(`Invalid tenant name in the directory: ${JSON.stringify(name)}`);
  }
  return Object.freeze({ name, ...RecordSchema.parse(JSON.parse(json)) });
};

/**
The directory's keys. The braces put both in one hash slot, so one pipeline reads both and the
controller can swap in a complete hash with RENAME, also on a clustered Valkey.
*/
/** How far ahead of this process's clock the controller's heartbeat may be. */
const MAX_HEARTBEAT_SKEW_MS = 60_000;

/** Bounded stand-in for a value: its length and a SHA-256, so a huge bad value is not kept in memory. */
const fingerprint = (value: string): string => `${value.length}:${createHash('sha256').update(value).digest('hex')}`;

export const directoryKeys = (prefix: string) => ({
  tenants: `{${prefix}}:tenants`,
  heartbeat: `{${prefix}}:heartbeat`,
});

export interface ValkeyTenantDirectoryOptions {
  /** The connection; `lazyConnect` and `commandTimeout` are set here. */
  connection: RedisOptions;
  /** Keys are `{<prefix>}:tenants` (a hash, one field per tenant) and `{<prefix>}:heartbeat`. */
  prefix: string;
  /** The directory is out of date once the writer's heartbeat is older than this. */
  maxStaleMs: number;
  /** How many records keep their identity; the registry's activation cache is no larger. */
  maxRecords: number;
  /** One Valkey round trip may take this long before the tenant is refused. */
  commandTimeoutMs?: number;
  /** A record that does not parse. The tenant is treated as unknown. */
  onInvalid?: (name: string, error: unknown) => void;
  /** A connection error. Requests are refused meanwhile; ioredis reconnects by itself. */
  onConnectionError?: (error: Error) => void;
  /** Called when the directory goes stale or comes back, not on every request. */
  onStaleChange?: (stale: boolean, heartbeatAgeMs: number | null) => void;
  now?: () => number;
  /** Test seam. */
  createClient?: (
    options: RedisOptions,
  ) => Pick<Redis, 'connect' | 'get' | 'pipeline' | 'quit' | 'disconnect' | 'status' | 'on'>;
}

/**
The directory a controller keeps in Valkey: a hash with one JSON record per tenant, and a
heartbeat the controller refreshes while it is in sync.

Valkey is asked on every request, so a suspension or a move counts from the next request on.
The registry keeps a tenant's activation only while the directory hands back the same record
object, so a record is parsed once and the same frozen object is returned while its JSON is
unchanged.
*/
export class ValkeyTenantDirectory implements TenantDirectory {
  private client: ReturnType<NonNullable<ValkeyTenantDirectoryOptions['createClient']>>;
  private records = new Map<string, { json: string; record: TenantRecord }>();
  /** A fingerprint of the invalid JSON last seen per tenant: reported once, not on every request. */
  private invalid = new Map<string, string>();
  private stale = false;
  private readonly tenantsKey: string;
  private readonly heartbeatKey: string;

  constructor(private options: ValkeyTenantDirectoryOptions) {
    const create = options.createClient ?? ((connection: RedisOptions) => new Redis(connection));
    this.client = create({
      ...options.connection,
      lazyConnect: true,
      commandTimeout: options.commandTimeoutMs ?? 500,
      // While the connection is down a request is refused at once instead of waiting in a queue.
      enableOfflineQueue: false,
    });
    this.client.on('error', (error: Error) => options.onConnectionError?.(error));
    const keys = directoryKeys(options.prefix);
    this.tenantsKey = keys.tenants;
    this.heartbeatKey = keys.heartbeat;
  }

  /** Connects, and stops start-up when the directory has never been written. */
  async start(timeoutMs = 10_000): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out connecting to the tenant directory')), timeoutMs);
    });
    try {
      if (this.client.status === 'wait') {
        await Promise.race([this.client.connect(), timeout]);
      }
      const heartbeat = await Promise.race([this.client.get(this.heartbeatKey), timeout]);
      if (heartbeat === null) {
        throw new Error(`the tenant directory has no ${this.heartbeatKey}: is its controller running?`);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    try {
      await this.client.quit();
    } catch {
      this.client.disconnect();
    }
  }

  async get(name: string): Promise<TenantRecord | undefined> {
    let results: [Error | null, unknown][] | null;
    try {
      results = await this.client.pipeline().hget(this.tenantsKey, name).get(this.heartbeatKey).exec();
    } catch (error) {
      throw new TenantDirectoryUnavailableError('Valkey did not answer', { cause: error });
    }
    if (!results || results.some(([error]) => error)) {
      const error = results?.find(([error]) => error)?.[0];
      throw new TenantDirectoryUnavailableError('Valkey did not answer', { cause: error });
    }

    const [[, json], [, heartbeat]] = results;
    this.checkHeartbeat(heartbeat);

    if (typeof json !== 'string') {
      this.records.delete(name);
      this.invalid.delete(name);
      return undefined;
    }

    const known = this.records.get(name);
    if (known && known.json === json) {
      // Most recently used last, so the oldest is the first to go.
      this.records.delete(name);
      this.records.set(name, known);
      return known.record;
    }

    if (this.invalid.get(name) === fingerprint(json)) {
      return undefined;
    }

    let record: TenantRecord;
    try {
      record = parseTenantRecord(name, json);
    } catch (error) {
      this.records.delete(name);
      this.invalid.delete(name);
      this.invalid.set(name, fingerprint(json));
      while (this.invalid.size > this.options.maxRecords) {
        this.invalid.delete(this.invalid.keys().next().value as string);
      }
      this.options.onInvalid?.(name, error);
      return undefined;
    }
    this.invalid.delete(name);
    this.records.delete(name);
    this.records.set(name, { json, record });
    while (this.records.size > this.options.maxRecords) {
      const oldest = this.records.keys().next().value as string;
      this.records.delete(oldest);
    }
    return record;
  }

  private checkHeartbeat(value: unknown) {
    const now = (this.options.now ?? Date.now)();
    const at = typeof value === 'string' ? Number(value) : NaN;
    const age = Number.isFinite(at) ? now - at : null;
    // A clock that runs a little ahead is normal; a heartbeat further ahead than that was not written by a controller in sync.
    const stale = age === null || age > this.options.maxStaleMs || age < -MAX_HEARTBEAT_SKEW_MS;
    if (stale !== this.stale) {
      this.stale = stale;
      this.options.onStaleChange?.(stale, age);
    }
    if (stale) {
      throw new TenantDirectoryUnavailableError(
        age === null
          ? 'no heartbeat from its controller'
          : age < 0
            ? `last heartbeat ${Math.round(-age / 1000)}s in the future`
            : `last heartbeat ${Math.round(age / 1000)}s ago`,
      );
    }
  }
}
