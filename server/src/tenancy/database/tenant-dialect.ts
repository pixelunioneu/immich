import {
  DatabaseConnection,
  Dialect,
  Driver,
  Kysely,
  KyselyConfig,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  QueryCompiler,
  TransactionSettings,
} from 'kysely';
import { TenantPools } from 'src/tenancy/database/tenant-pools.js';
import { currentTenant } from 'src/tenancy/tenant-context.js';

type CompileQuery = QueryCompiler['compileQuery'];

/**
PixelUnion: the Kysely driver of a shared API.

There is still one `Kysely` object, injected into every repository as before. What changes
is where a connection comes from: each time Kysely asks for one, the driver looks up the
tenant of the running code and takes the connection from that tenant's pool. A query, a
transaction or a stream holds one connection from start to end, so it stays on one tenant.

With no tenant in context there is no connection: `currentTenant` throws.
*/
export class TenantDispatchDriver implements Driver {
  constructor(private pools: TenantPools) {}

  init(): Promise<void> {
    this.pools.start();
    return Promise.resolve();
  }

  acquireConnection(): Promise<DatabaseConnection> {
    return this.pools.acquire(currentTenant('a database query'));
  }

  releaseConnection(connection: DatabaseConnection): Promise<void> {
    return this.pools.release(connection);
  }

  beginTransaction(connection: DatabaseConnection, settings: TransactionSettings): Promise<void> {
    return this.pools.driverOf(connection).beginTransaction(connection, settings);
  }

  commitTransaction(connection: DatabaseConnection): Promise<void> {
    return this.pools.driverOf(connection).commitTransaction(connection);
  }

  rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    return this.pools.driverOf(connection).rollbackTransaction(connection);
  }

  savepoint(connection: DatabaseConnection, name: string, compileQuery: CompileQuery): Promise<void> {
    return this.required(connection, 'savepoint')(connection, name, compileQuery);
  }

  rollbackToSavepoint(connection: DatabaseConnection, name: string, compileQuery: CompileQuery): Promise<void> {
    return this.required(connection, 'rollbackToSavepoint')(connection, name, compileQuery);
  }

  releaseSavepoint(connection: DatabaseConnection, name: string, compileQuery: CompileQuery): Promise<void> {
    return this.required(connection, 'releaseSavepoint')(connection, name, compileQuery);
  }

  destroy(): Promise<void> {
    return this.pools.destroy();
  }

  private required<K extends 'savepoint' | 'rollbackToSavepoint' | 'releaseSavepoint'>(
    connection: DatabaseConnection,
    method: K,
  ): NonNullable<Driver[K]> {
    const driver = this.pools.driverOf(connection);
    const fn = driver[method];
    if (!fn) {
      throw new Error(`The tenant driver does not support ${method}`);
    }
    return fn.bind(driver) as NonNullable<Driver[K]>;
  }
}

export class TenantDispatchDialect implements Dialect {
  constructor(private pools: TenantPools) {}

  createDriver(): Driver {
    return new TenantDispatchDriver(this.pools);
  }

  createQueryCompiler(): QueryCompiler {
    return new PostgresQueryCompiler();
  }

  createAdapter() {
    return new PostgresAdapter();
  }

  createIntrospector(db: Kysely<any>) {
    return new PostgresIntrospector(db);
  }
}

/** Drop-in for `getKyselyConfig` in shared mode: same logging, tenant-dispatching dialect. */
export const getTenantKyselyConfig = (pools: TenantPools, log: KyselyConfig['log']): KyselyConfig => ({
  dialect: new TenantDispatchDialect(pools),
  log,
});
