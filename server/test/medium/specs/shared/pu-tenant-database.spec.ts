import { Kysely, sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTenantPostgres } from 'src/tenancy/database/tenant-postgres.js';
import { TenantRegistry } from 'src/tenancy/tenant-registry.js';
import { seedUser, startSharedApi, type SharedHarness } from 'test/medium/specs/shared/harness.js';

/**
PixelUnion: the database guards of shared mode, against a real Postgres.

What is proven here holds for the role setup the harness creates (see harness.ts): a login
that inherits nothing, and tenant roles with rights in their own database only. Whether
production roles are set up like that is a separate question.
*/

const USER_ID = '33333333-3333-4333-8333-333333333333';

const withDispatchingDb = async (
  set: import('src/tenancy/database/tenant-pools.js').TenantPools,
  dialect: typeof import('src/tenancy/database/tenant-dialect.js'),
  work: (db: Kysely<any>) => Promise<void>,
) => {
  const db = new Kysely<any>(dialect.getTenantKyselyConfig(set, undefined));
  try {
    await work(db);
  } finally {
    await db.destroy();
  }
};

const nameOf = async (db: Kysely<any>) => {
  const row = await db.selectFrom('user').select('name').where('id', '=', USER_ID).executeTakeFirstOrThrow();
  return row.name as string;
};

describe('shared API: database guards', () => {
  let harness: SharedHarness;
  let pools: typeof import('src/tenancy/database/tenant-pools.js');
  let dialect: typeof import('src/tenancy/database/tenant-dialect.js');
  let context: typeof import('src/tenancy/tenant-context.js');

  const settings = (overrides: Partial<{ maxPools: number; poolSize: number; maxConnections: number }> = {}) => ({
    nameTemplate: harness.names.database('{tenant}'),
    roleTemplate: harness.names.role('{tenant}'),
    maxPools: 8,
    poolSize: 2,
    connectionIdleSeconds: 5,
    poolIdleSeconds: 60,
    maxConnections: 100,
    ...overrides,
  });

  const tenant = (name: string, overrides: Partial<{ database: string; role: string }> = {}) => ({
    name,
    record: { name, status: 'active', storageServer: 'cell1', version: '0', quotaGb: null },
    database: harness.names.database(name),
    role: harness.names.role(name),
    mediaRoot: '/nowhere',
    mediaLocation: '/data',
    keyPrefix: `tenant:{${name}}`,
    externalDomain: `https://${name}.shared.test`,
    ...overrides,
  });

  const connection = () => ({ connectionType: 'url' as const, url: harness.loginUrl(harness.names.database('alpha')) });

  beforeAll(async () => {
    // One registry slot, so that a request of one tenant pushes the other out of it. The pool settings are for the
    // server only; the pool sets the tests build themselves take theirs from `settings()`.
    harness = await startSharedApi({ env: { PU_SHARED_MAX_ACTIVE_TENANTS: '1', PU_SHARED_DB_POOL_SIZE: '2' } });
    pools = await import('src/tenancy/database/tenant-pools.js');
    dialect = await import('src/tenancy/database/tenant-dialect.js');
    context = await import('src/tenancy/tenant-context.js');
    for (const name of ['alpha', 'beta']) {
      await seedUser(harness.tenants[name], {
        id: USER_ID,
        email: 'same@example.com',
        name: `user-of-${name}`,
        apiKey: `key-${name}`,
      });
    }
  }, 120_000);

  afterAll(async () => {
    await harness?.close();
  });

  const getMe = (name: string) =>
    harness.request({ host: `${name}.shared.test`, path: '/api/users/me', headers: { 'x-api-key': `key-${name}` } });

  /** Locks alpha's `user` table from a superuser session, so that its requests stop in the database. */
  const lockUsersOfAlpha = async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const done = harness.tenants.alpha.db.transaction().execute(async (trx) => {
      await sql`LOCK TABLE "user" IN ACCESS EXCLUSIVE MODE`.execute(trx);
      locked();
      await released;
    });
    await isLocked;
    return async () => {
      release();
      await done;
    };
  };

  /** Resolves once the server has `count` connections of the shared login waiting for a lock of alpha. */
  const waitForBlocked = (count: number) =>
    vi.waitFor(
      async () => {
        const { rows } = await sql<{ waiting: number }>`
          select count(*)::int as waiting from pg_stat_activity
          where datname = ${harness.names.database('alpha')} and usename = ${harness.names.login}
            and wait_event_type = 'Lock'
        `.execute(harness.tenants.alpha.db);
        expect(rows[0].waiting).toBe(count);
      },
      { timeout: 20_000, interval: 50 },
    );

  describe('a tenant pool', () => {
    it('opens the tenant database even though the login URL names another one', async () => {
      const db = createTenantPostgres({
        connection: connection(),
        database: harness.names.database('beta'),
        role: harness.names.role('beta'),
        maxConnections: 1,
        idleSeconds: 5,
      });
      try {
        const [row] = await db`select current_database()::text as database`;
        expect(row.database).toBe(harness.names.database('beta'));
      } finally {
        await db.end();
      }
    });

    it('runs every connection as the tenant role, not as the login', async () => {
      const db = createTenantPostgres({
        connection: connection(),
        database: harness.names.database('alpha'),
        role: harness.names.role('alpha'),
        maxConnections: 3,
        idleSeconds: 5,
      });
      try {
        // Three at once, so three connections are opened.
        const rows = await Promise.all(
          [1, 2, 3].map(() => db`select current_user::text as role, session_user::text as login, pg_sleep(0.2)`),
        );
        for (const [row] of rows) {
          expect(row.role).toBe(harness.names.role('alpha'));
          expect(row.login).toBe(harness.names.login);
        }
      } finally {
        await db.end();
      }
    });

    it("cannot read another tenant's database as its own role", async () => {
      const db = createTenantPostgres({
        connection: connection(),
        database: harness.names.database('beta'),
        role: harness.names.role('alpha'),
        maxConnections: 1,
        idleSeconds: 5,
      });
      try {
        await expect(db`select name from "user"`).rejects.toThrow(/permission denied/);
      } finally {
        await db.end();
      }
    });

    it('cannot become a role the login is not a member of', async () => {
      const db = createTenantPostgres({
        connection: connection(),
        database: harness.names.database('alpha'),
        role: 'postgres',
        maxConnections: 1,
        idleSeconds: 5,
      });
      try {
        await expect(db`select 1`).rejects.toThrow(/permission denied/);
      } finally {
        await db.end({ timeout: 1 });
      }
    });

    it('the login can read nothing without a tenant role', async () => {
      const { createPostgres } = await import('@immich/sql-tools');
      const db = createPostgres({ maxConnections: 1, connection: connection() });
      try {
        await expect(db`select name from "user"`).rejects.toThrow(/permission denied/);
      } finally {
        await db.end();
      }
    });
  });

  describe('the pool set', () => {
    it('refuses a pool that opened another database than the one it was built for', async () => {
      const set = new pools.TenantPools({
        connection: connection(),
        settings: settings(),
        // A driver that ignores the database it is given: the bug this guard exists for.
        createPostgres: (options) => createTenantPostgres({ ...options, database: harness.names.database('alpha') }),
      });
      try {
        await expect(set.verify(tenant('beta'))).rejects.toMatchObject({ reason: 'mismatch' });
        await expect(set.acquire(tenant('beta'))).rejects.toMatchObject({ reason: 'mismatch' });
        expect(set.stats().pools).toBe(0);
      } finally {
        await set.destroy();
      }
    });

    it('refuses a pool that runs as another role than the one it was built for', async () => {
      const set = new pools.TenantPools({
        connection: connection(),
        settings: settings(),
        createPostgres: (options) => createTenantPostgres({ ...options, role: harness.names.login }),
      });
      try {
        await expect(set.verify(tenant('alpha'))).rejects.toMatchObject({ reason: 'mismatch' });
      } finally {
        await set.destroy();
      }
    });

    it('reports a tenant without a database as unavailable', async () => {
      const set = new pools.TenantPools({ connection: connection(), settings: settings() });
      try {
        await expect(set.verify(tenant('gamma'))).rejects.toMatchObject({ reason: 'unavailable' });
      } finally {
        await set.destroy();
      }
    });

    it('refuses two tenant objects that disagree about one tenant', async () => {
      const set = new pools.TenantPools({ connection: connection(), settings: settings() });
      try {
        await set.verify(tenant('alpha'));
        await expect(set.acquire(tenant('alpha', { database: harness.names.database('beta') }))).rejects.toMatchObject({
          reason: 'mismatch',
        });
      } finally {
        await set.destroy();
      }
    });

    it('closes the least recently used idle pool when there are too many', async () => {
      const set = new pools.TenantPools({ connection: connection(), settings: settings({ maxPools: 1 }) });
      try {
        await set.verify(tenant('alpha'));
        await set.verify(tenant('beta'));
        expect(set.stats().pools).toBe(1);
        // And alpha is simply opened again when asked for.
        await set.verify(tenant('alpha'));
        expect(set.stats().pools).toBe(1);
      } finally {
        await set.destroy();
      }
    });

    it('opens no pool beyond the connection budget while the others are in use', async () => {
      const set = new pools.TenantPools({
        connection: connection(),
        settings: settings({ maxPools: 10, poolSize: 2, maxConnections: 3 }),
      });
      try {
        const held = await set.acquire(tenant('alpha'));
        // alpha counts for its whole pool (2); beta's pool (2) would make 4 of 3.
        await expect(set.verify(tenant('beta'))).rejects.toMatchObject({ reason: 'exhausted' });
        expect(set.stats().pools).toBe(1);

        await set.release(held);
        // Idle, alpha can make room, and beta is served.
        await set.verify(tenant('beta'));
      } finally {
        await set.destroy();
      }
    });

    it('never closes a pool that has a connection out', async () => {
      const set = new pools.TenantPools({ connection: connection(), settings: settings({ maxPools: 1 }) });
      try {
        const held = await set.acquire(tenant('alpha'));
        await expect(set.verify(tenant('beta'))).rejects.toMatchObject({ reason: 'exhausted' });
        // The held connection still works, and still belongs to alpha.
        const result = await held.executeQuery<{ database: string }>({
          sql: 'select current_database()::text as database',
          parameters: [],
          query: { kind: 'RawNode' } as never,
          queryId: { queryId: 'test' },
        });
        expect(result.rows[0].database).toBe(harness.names.database('alpha'));
        await set.release(held);
        await set.verify(tenant('beta'));
      } finally {
        await set.destroy();
      }
    });
  });

  describe('the dispatching Kysely', () => {
    // eslint-disable-next-line unicorn/consistent-function-scoping -- closes over the harness set up in beforeAll
    const withDb = (work: (db: Kysely<any>) => Promise<void>) =>
      withDispatchingDb(new pools.TenantPools({ connection: connection(), settings: settings() }), dialect, work);

    it('sends each query to the database of the tenant in context', async () => {
      await withDb(async (db) => {
        const [alpha, beta] = await Promise.all([
          context.runAsTenant(tenant('alpha'), () => nameOf(db)),
          context.runAsTenant(tenant('beta'), () => nameOf(db)),
        ]);
        expect(alpha).toBe('user-of-alpha');
        expect(beta).toBe('user-of-beta');
      });
    });

    it('has no connection for code without a tenant', async () => {
      await withDb(async (db) => {
        await expect(nameOf(db)).rejects.toThrow(/No tenant in context/);
        await expect(sql`select 1`.execute(db)).rejects.toThrow(/No tenant in context/);
        await expect(db.transaction().execute(() => Promise.resolve())).rejects.toThrow(/No tenant in context/);
      });
    });

    it('keeps a transaction on one tenant, and refuses a switch inside it', async () => {
      await withDb(async (db) => {
        await context.runAsTenant(tenant('alpha'), () =>
          db.transaction().execute(async (trx) => {
            const row = await sql<{ database: string }>`select current_database()::text as database`.execute(trx);
            expect(row.rows[0].database).toBe(harness.names.database('alpha'));
            expect(() => context.runAsTenant(tenant('beta'), () => nameOf(db))).toThrow(/switch tenant/);
          }),
        );
      });
    });

    it('keeps many interleaved queries on their own tenant', async () => {
      await withDb(async (db) => {
        const results = await Promise.all(
          Array.from({ length: 100 }, (_, index) => {
            const name = index % 2 === 0 ? 'alpha' : 'beta';
            return context.runAsTenant(tenant(name), async () => {
              // A pause in the middle, so the two tenants' continuations interleave.
              await new Promise((resolve) => setTimeout(resolve, index % 7));
              return { name, got: await nameOf(db) };
            });
          }),
        );
        for (const { name, got } of results) {
          expect(got).toBe(`user-of-${name}`);
        }
      });
    });

    it('streams from the database of the tenant in context', async () => {
      await withDb(async (db) => {
        const rows: string[] = [];
        await context.runAsTenant(tenant('beta'), async () => {
          for await (const row of db.selectFrom('user').select('name').where('id', '=', USER_ID).stream()) {
            rows.push(row.name);
          }
        });
        expect(rows).toEqual(['user-of-beta']);
      });
    });
  });

  describe('one tenant and another', () => {
    it('serves a request that was in flight when its tenant was evicted', async () => {
      const registry = harness.app.get(TenantRegistry);
      const before = await registry.resolve('alpha');
      // Kept while it is the tenant in use.
      await expect(registry.resolve('alpha')).resolves.toBe(before);

      const unlock = await lockUsersOfAlpha();
      let inFlight: ReturnType<typeof getMe>;
      try {
        inFlight = getMe('alpha');
        await waitForBlocked(1);
        await expect(getMe('beta')).resolves.toMatchObject({ json: { name: 'user-of-beta' } });
      } finally {
        await unlock();
      }

      const reply = await inFlight;
      expect(reply.status).toBe(200);
      expect(reply.json).toMatchObject({ name: 'user-of-alpha' });
      // It was evicted: asked for again, the tenant is activated anew.
      expect(await registry.resolve('alpha')).not.toBe(before);
    }, 60_000);

    it('keeps answering one while the whole pool of the other waits for a lock', async () => {
      await expect(getMe('alpha')).resolves.toMatchObject({ status: 200 });

      const unlock = await lockUsersOfAlpha();
      let answered = 0;
      let waiting: ReturnType<typeof getMe>[];
      try {
        // Two hold the pool's connections and stop at the lock; the rest queue for a connection.
        waiting = Array.from({ length: 20 }, () =>
          getMe('alpha').then((reply) => {
            answered++;
            return reply;
          }),
        );
        await waitForBlocked(2);

        for (let index = 0; index < 30; index++) {
          const reply = await getMe('beta');
          expect(reply.status).toBe(200);
          expect(reply.json).toMatchObject({ name: 'user-of-beta' });
        }
        // Every request of beta finished while none of alpha had.
        expect(answered).toBe(0);
      } finally {
        await unlock();
      }

      for (const reply of await Promise.all(waiting)) {
        expect(reply.status).toBe(200);
        expect(reply.json).toMatchObject({ name: 'user-of-alpha' });
      }
    }, 60_000);
  });
});
