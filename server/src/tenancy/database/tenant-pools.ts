import { DatabaseConnectionParams } from '@immich/sql-tools';
import { DatabaseConnection, Driver } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';
import type { Notice, Sql } from 'postgres';
import { createTenantPostgres } from 'src/tenancy/database/tenant-postgres.js';
import type { SharedApiSettings } from 'src/tenancy/shared-settings.js';
import type { Tenant } from 'src/tenancy/tenant.js';

/**
PixelUnion: the database pools of a shared API, one per tenant, opened on first use.

A shared process can reach every tenant's database, so which pool a query lands on is the
whole of the isolation. Three things make that load-bearing rather than assumed:

1. A pool is only ever built from an activated `Tenant`, whose database and role names were
   derived once from a validated tenant name.
2. Every connection of a pool starts in the tenant's role, so even a pool pointed at the
   wrong database could not read it: the role has no rights there.
3. Before a pool hands out its first connection it asks the server where it is and who it
   is, and refuses to be used if either answer is not the expected one.

Pools are bounded: the least recently used idle ones are closed when there are too many, and
a pool nobody used for a while is closed by the reaper. A pool with a connection out is never
closed under its user.
*/

export class TenantDatabaseError extends Error {
  constructor(
    public reason: 'mismatch' | 'unavailable' | 'exhausted' | 'closed',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'TenantDatabaseError';
  }
}

export interface TenantPoolsOptions {
  connection: DatabaseConnectionParams;
  settings: SharedApiSettings['database'];
  onNotice?: (notice: Notice) => void;
  /** Test seam: builds the postgres.js instance for a tenant. */
  createPostgres?: typeof createTenantPostgres;
}

type Entry = {
  tenant: string;
  database: string;
  role: string;
  sql: Sql;
  driver: Driver;
  /** Resolves once the pool has proven it is on the right database as the right role. */
  verified: Promise<void>;
  /** Connections handed out and not yet returned. */
  active: number;
  lastUsed: number;
};

export type PoolStats = { pools: number; connections: number; active: number };

export class TenantPools {
  private entries = new Map<string, Entry>();
  private owners = new WeakMap<DatabaseConnection, Entry>();
  private reaper?: NodeJS.Timeout;
  private destroyed = false;

  constructor(private options: TenantPoolsOptions) {}

  start() {
    const interval = Math.min(this.options.settings.poolIdleSeconds * 1000, 60_000);
    this.reaper = setInterval(() => this.reap(), interval);
    this.reaper.unref();
  }

  /** Proves the tenant's pool is usable without running anything on it. Used at activation. */
  async verify(tenant: Tenant): Promise<void> {
    await this.entry(tenant).verified;
  }

  async acquire(tenant: Tenant): Promise<DatabaseConnection> {
    const entry = this.entry(tenant);
    // Counted before the first await, so the pool cannot be evicted while this caller waits.
    entry.active++;
    try {
      await entry.verified;
      const connection = await entry.driver.acquireConnection();
      this.owners.set(connection, entry);
      return connection;
    } catch (error) {
      entry.active--;
      throw error;
    }
  }

  async release(connection: DatabaseConnection): Promise<void> {
    const entry = this.owner(connection);
    this.owners.delete(connection);
    entry.active--;
    entry.lastUsed = Date.now();
    await entry.driver.releaseConnection(connection);
  }

  /** The driver that owns a connection, for the transaction calls Kysely makes on it. */
  driverOf(connection: DatabaseConnection): Driver {
    return this.owner(connection).driver;
  }

  stats(): PoolStats {
    let connections = 0;
    let active = 0;
    for (const entry of this.entries.values()) {
      connections += this.openConnections(entry);
      active += entry.active;
    }
    return { pools: this.entries.size, connections, active };
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    if (this.reaper) {
      clearInterval(this.reaper);
    }
    const entries = this.entries.values().toArray();
    this.entries.clear();
    await Promise.allSettled(entries.map((entry) => entry.driver.destroy()));
  }

  private owner(connection: DatabaseConnection): Entry {
    const entry = this.owners.get(connection);
    if (!entry) {
      throw new TenantDatabaseError('closed', 'Connection does not belong to a tenant pool');
    }
    return entry;
  }

  private entry(tenant: Tenant): Entry {
    if (this.destroyed) {
      throw new TenantDatabaseError('closed', 'Tenant pools are closed');
    }

    const existing = this.entries.get(tenant.name);
    if (existing) {
      // The names are derived from the tenant name, so a difference means two `Tenant`
      // objects disagree about one tenant. Never serve from a pool in that state.
      if (existing.database !== tenant.database || existing.role !== tenant.role) {
        throw new TenantDatabaseError('mismatch', 'Tenant pool does not match the tenant it was asked for');
      }
      existing.lastUsed = Date.now();
      // Re-insert so iteration order stays least recently used first.
      this.entries.delete(tenant.name);
      this.entries.set(tenant.name, existing);
      return existing;
    }

    this.makeRoom();

    const { settings, connection, onNotice } = this.options;
    const create = this.options.createPostgres ?? createTenantPostgres;
    const sql = create({
      connection,
      database: tenant.database,
      role: tenant.role,
      maxConnections: settings.poolSize,
      idleSeconds: settings.connectionIdleSeconds,
      onNotice,
    });
    const driver = new PostgresJSDialect({ postgres: sql }).createDriver();

    const entry: Entry = {
      tenant: tenant.name,
      database: tenant.database,
      role: tenant.role,
      sql,
      driver,
      verified: Promise.resolve(),
      active: 0,
      lastUsed: Date.now(),
    };
    entry.verified = this.verifyEntry(entry);

    // A failed check drops the pool, so the next request builds a fresh one and asks again;
    // a database that was restarting should not leave a pool that is refused forever. The
    // handler also marks the rejection as seen, for a pool nobody ends up awaiting.
    entry.verified.catch(() => {
      if (this.entries.get(tenant.name) === entry) {
        this.entries.delete(tenant.name);
      }
      void entry.driver.destroy().catch(() => {});
    });

    this.entries.set(tenant.name, entry);
    return entry;
  }

  /**
  Asks the server which database this pool opened and which role it runs as. A wrong answer
  to either would be a read of another tenant's data, so the pool is refused.
  */
  private async verifyEntry(entry: Entry): Promise<void> {
    let row: { database: string; role: string } | undefined;
    try {
      await entry.driver.init();
      const rows = await entry.sql<{ database: string; role: string }[]>`
        select current_database()::text as database, current_user::text as role
      `;
      row = rows[0];
    } catch (error) {
      throw new TenantDatabaseError('unavailable', 'Tenant database is not available', { cause: error });
    }

    if (!row || row.database !== entry.database || row.role !== entry.role) {
      throw new TenantDatabaseError('mismatch', 'Tenant pool opened the wrong database or role');
    }
  }

  private makeRoom() {
    const { maxPools, maxConnections, poolSize } = this.options.settings;

    // Oldest first. Only idle pools can go; one with a connection out stays.
    for (const entry of this.entries.values()) {
      const tooManyPools = this.entries.size >= maxPools;
      const tooManyConnections = this.stats().connections + poolSize > maxConnections;
      if (!tooManyPools && !tooManyConnections) {
        return;
      }
      if (entry.active === 0) {
        this.close(entry);
      }
    }

    if (this.entries.size >= maxPools) {
      throw new TenantDatabaseError('exhausted', 'Too many tenant pools are in use');
    }
    // Every idle pool is gone and the ones in use still fill the budget: one more would go past
    // what the database server was sized for, and that would hurt every tenant.
    if (this.stats().connections + poolSize > maxConnections) {
      throw new TenantDatabaseError('exhausted', 'Too many tenant database connections are in use');
    }
  }

  private reap() {
    const cutoff = Date.now() - this.options.settings.poolIdleSeconds * 1000;
    for (const entry of this.entries.values()) {
      if (entry.active === 0 && entry.lastUsed < cutoff) {
        this.close(entry);
      }
    }
  }

  private close(entry: Entry) {
    if (this.entries.get(entry.tenant) === entry) {
      this.entries.delete(entry.tenant);
    }
    void entry.driver.destroy().catch(() => {});
  }

  private openConnections(entry: Entry): number {
    // postgres.js does not publish its connection count. An idle pool closes its
    // connections after the idle timeout, so a pool in use is counted at its ceiling and
    // an idle one as a single connection; the budget errs on the careful side.
    return entry.active > 0 ? this.options.settings.poolSize : 1;
  }
}
