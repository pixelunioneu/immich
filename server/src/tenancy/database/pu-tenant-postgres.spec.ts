import { createPostgres } from '@immich/sql-tools';
import { createTenantPostgres } from 'src/tenancy/database/tenant-postgres.js';

/**
A tenant pool must read and write values exactly as the single-tenant connection does. The
two are built by different code (see tenant-postgres.ts), so this holds them together.
Neither instance connects: postgres.js only opens a connection on the first query.
*/
describe('tenant postgres', () => {
  const connection = { connectionType: 'url' as const, url: 'postgres://login:secret@db.internal:5433/elsewhere' };
  const single = createPostgres({ connection });
  const tenant = createTenantPostgres({
    connection,
    database: 'tenant-db',
    role: 'tenant-role',
    maxConnections: 4,
    idleSeconds: 30,
  });

  afterAll(async () => {
    await Promise.all([single.end(), tenant.end()]);
  });

  it('takes host, port and login from the shared connection, and the database from the tenant', () => {
    expect(tenant.options).toMatchObject({
      host: ['db.internal'],
      port: [5433],
      user: 'login',
      database: 'tenant-db',
      max: 4,
      idle_timeout: 30,
    });
    // The connection string named another database; it must not win.
    expect(single.options.database).toBe('elsewhere');
  });

  it('starts every session in the tenant role', () => {
    expect(tenant.options.connection).toMatchObject({ role: 'tenant-role' });
  });

  it('uses the same session settings as the single-tenant connection', () => {
    const { role: _role, application_name: tenantApp, ...rest } = tenant.options.connection as Record<string, string>;
    const { application_name: singleApp, ...expected } = single.options.connection as Record<string, string>;
    expect(rest).toEqual(expected);
    expect(tenantApp).not.toBe(singleApp);
  });

  it('parses and serializes the same types the same way', () => {
    const parsers = (sql: typeof single) => sql.options.parsers as Record<string, (value: string) => unknown>;
    const serializers = (sql: typeof single) => sql.options.serializers as Record<string, (value: any) => unknown>;

    expect(Object.keys(parsers(tenant)).toSorted()).toEqual(Object.keys(parsers(single)).toSorted());
    expect(Object.keys(serializers(tenant)).toSorted()).toEqual(Object.keys(serializers(single)).toSorted());

    const samples: Record<string, string[]> = {
      20: ['0', '9007199254740991', '-42'],
      1700: ['12', '12.75'],
      1082: ['2024-02-29'],
      1114: ['2024-02-29 12:34:56.789', '0001-01-01 00:00:00'],
      1184: ['2024-02-29 12:34:56.789+00', '0099-12-31 23:59:59+00'],
    };
    for (const [oid, values] of Object.entries(samples)) {
      for (const value of values) {
        expect(parsers(tenant)[oid](value), `oid ${oid}: ${value}`).toEqual(parsers(single)[oid](value));
      }
    }

    const date = new Date('2024-02-29T12:34:56.789Z');
    expect(serializers(tenant)[1184](date)).toEqual(serializers(single)[1184](date));
    expect(serializers(tenant)[20](42)).toEqual(serializers(single)[20](42));
  });
});
