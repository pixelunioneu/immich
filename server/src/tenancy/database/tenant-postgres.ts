import { DatabaseConnectionParams, asPostgresConfig } from '@immich/sql-tools';
import postgres, { Notice } from 'postgres';

/**
PixelUnion: one postgres.js instance for one tenant's database, in shared mode.

It has to read and write values exactly as the server's single-tenant connection does, which
is built by `createPostgres` in @immich/sql-tools. That function takes no extra options, and
a tenant pool needs three it does not have: its own database, a role for the session and an
idle timeout. So the type handling is repeated here, and `pu-tenant-postgres.spec.ts` holds
the two together.
*/
export interface TenantPostgresOptions {
  /** The shared login: host, port, user and password. Its database is ignored. */
  connection: DatabaseConnectionParams;
  database: string;
  /** Every session of this pool runs as this role. */
  role: string;
  maxConnections: number;
  idleSeconds: number;
  onNotice?: (notice: Notice) => void;
}

export const APPLICATION_NAME = 'immich-shared-api';

export const createTenantPostgres = (options: TenantPostgresOptions) => {
  const { connection, database, role, maxConnections, idleSeconds, onNotice } = options;
  if (!database || !role) {
    throw new Error('A tenant pool needs a database and a role');
  }

  // Parsed into parts first, and the database set on the parts. The connection string is
  // never handed to the driver next to a `database` option: drivers differ in which of the
  // two wins, and the wrong winner sends every tenant to one database without an error.
  const base = asPostgresConfig(connection);

  return postgres({
    host: base.host,
    port: base.port,
    username: base.username,
    password: base.password,
    database,
    ssl: base.ssl,
    max: maxConnections,
    idle_timeout: idleSeconds,
    connection: {
      TimeZone: 'UTC',
      DateStyle: 'ISO',
      // A start-up parameter, so it holds for every connection the pool ever opens,
      // including ones opened after a reconnect. The server refuses the connection if the
      // login may not become this role.
      role,
      application_name: APPLICATION_NAME,
    },
    types: {
      date: {
        to: 1184,
        from: [1082, 1114, 1184],
        serialize: (x: Date | string) => (x instanceof Date ? x.toISOString() : x),
        parse: (x: string) =>
          new Date(x.startsWith('00') && x[10] === ' ' ? x.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00') : x),
      },
      bigint: {
        to: 20,
        from: [20, 1700],
        parse: (value: string) => Number.parseInt(value),
        serialize: (value: number) => value.toString(),
      },
    },
    onnotice: onNotice,
  });
};
