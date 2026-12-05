import { createPostgres } from '@immich/sql-tools';
import type { INestApplication } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { PostgresJSDialect } from 'kysely-postgres-js';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { StorageFolder } from 'src/enum.js';
import type { DB } from 'src/schema/index.js';

/**
A shared API in this process, on real databases: one Postgres server, one login role, and a
database plus a role per tenant, set up the way shared mode expects them.

The role setup is what makes a misrouted pool fail, so it is part of what the tests prove,
and it only proves it for this setup: a login that cannot do anything by itself (NOINHERIT),
tenant roles that own their database and have no rights anywhere else.
*/

export const BASE_DOMAIN = 'shared.test';
export const CELL = 'cell1';

/** The image the e2e stack runs, so it is usually on the machine already. */
const VALKEY_IMAGE =
  'ghcr.io/valkey-io/valkey:9@sha256:3add1a336a920ea54770a001ab6feb3da5fceea96a40373a3a2cd469b815f0b7';

export type SeedDb = Kysely<DB>;

export interface SharedTenant {
  name: string;
  host: string;
  database: string;
  role: string;
  mediaRoot: string;
  /** A superuser connection to the tenant's database, for arranging and asserting. */
  db: SeedDb;
}

export interface SharedHarness {
  app: INestApplication;
  port: number;
  /** Set when the harness was started with `valkey: true`. */
  valkey?: { host: string; port: number };
  tenants: Record<string, SharedTenant>;
  directory: string;
  loginUrl: (database: string) => string;
  adminUrl: (database: string) => string;
  names: { database: (tenant: string) => string; role: (tenant: string) => string; login: string };
  writeTenantFile: (records: Record<string, Partial<TenantFileRecord>>) => void;
  request: (options: RequestOptions) => Promise<Response>;
  /** One socket, requests strictly in the order given: the next one is written when the previous is answered. */
  keepAliveAgent: () => http.Agent;
  close: () => Promise<void>;
}

export interface TenantFileRecord {
  status: string;
  storageServer: string;
  version: string;
  quotaGb: number | null;
  idp: boolean;
}

export interface RequestOptions {
  host: string;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  agent?: http.Agent;
}

export interface Response {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: any;
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

export const hashKey = (key: string) => createHash('sha256').update(key).digest();

export const startSharedApi = async (
  options: {
    tenants?: string[];
    env?: Record<string, string>;
    /** Extra tenants in the tenant file that get no database or media root. */
    records?: Record<string, Partial<TenantFileRecord>>;
    /** Start a Valkey for this harness and point the server at it. */
    valkey?: boolean;
    configTemplate?: string;
    /** Leave the storage folders of the tenants without marker files, like a volume that is not mounted. */
    markers?: false;
  } = {},
): Promise<SharedHarness> => {
  const tenantNames = options.tenants ?? ['alpha', 'beta'];
  const testUrl = new URL(process.env.IMMICH_TEST_POSTGRES_URL!);
  const suffix = randomBytes(4).toString('hex');
  const login = `sh_${suffix}_login`;
  const password = 'login-password';
  const names = {
    database: (tenant: string) => `sh_${suffix}_db_${tenant}`,
    role: (tenant: string) => `sh_${suffix}_role_${tenant}`,
    login,
  };

  const urlFor = (user: string, pass: string, database: string) => {
    const url = new URL(testUrl.href);
    url.username = user;
    url.password = pass;
    url.pathname = `/${database}`;
    return url.href;
  };
  const adminUrl = (database: string) => urlFor(testUrl.username, testUrl.password, database);
  const loginUrl = (database: string) => urlFor(login, password, database);

  const admin = createPostgres({ maxConnections: 1, connection: { connectionType: 'url', url: adminUrl('postgres') } });
  await admin.unsafe(`CREATE ROLE "${login}" NOINHERIT LOGIN PASSWORD '${password}'`);

  const directory = mkdtempSync(join(tmpdir(), 'immich-shared-'));
  const tenants: Record<string, SharedTenant> = {};

  for (const name of tenantNames) {
    const database = names.database(name);
    const role = names.role(name);
    await admin.unsafe(`CREATE ROLE "${role}" NOLOGIN`);
    await admin.unsafe(`GRANT "${role}" TO "${login}"`);
    await admin.unsafe(`CREATE DATABASE "${database}" WITH TEMPLATE mich OWNER "${role}"`);
    await admin.unsafe(`REVOKE CONNECT ON DATABASE "${database}" FROM PUBLIC`);
    await admin.unsafe(`GRANT CONNECT ON DATABASE "${database}" TO "${login}"`);

    const db = new Kysely<DB>({
      dialect: new PostgresJSDialect({
        postgres: createPostgres({ maxConnections: 2, connection: { connectionType: 'url', url: adminUrl(database) } }),
      }),
    });
    // The template's objects belong to the superuser that migrated it. The tenant role gets
    // what a tenant's own role has on its own database, and nothing in any other.
    await sql`grant usage on schema public to ${sql.id(role)}`.execute(db);
    await sql`grant all on all tables in schema public to ${sql.id(role)}`.execute(db);
    await sql`grant all on all sequences in schema public to ${sql.id(role)}`.execute(db);
    await sql`grant execute on all routines in schema public to ${sql.id(role)}`.execute(db);

    const mediaRoot = join(directory, 'media', CELL, name);
    mkdirSync(mediaRoot, { recursive: true });
    // A tenant that has been used has the marker file of every storage folder (its worker writes them at
    // boot); activation refuses a tenant without them.
    if (options.markers !== false) {
      for (const folder of Object.values(StorageFolder)) {
        mkdirSync(join(mediaRoot, folder), { recursive: true });
        writeFileSync(join(mediaRoot, folder, '.immich'), String(Date.now()));
      }
    }

    tenants[name] = { name, host: `${name}.${BASE_DOMAIN}`, database, role, mediaRoot, db };
  }
  await admin.end();

  const tenantFile = join(directory, 'tenants.json');
  const { serverVersion } = await import('src/constants.js');
  const defaults = (): TenantFileRecord => ({
    status: 'active',
    storageServer: CELL,
    version: serverVersion.toString(),
    quotaGb: null,
    idp: false,
  });
  const writeTenantFile = (records: Record<string, Partial<TenantFileRecord>>) => {
    const all: Record<string, TenantFileRecord> = {};
    for (const [name, record] of Object.entries(records)) {
      all[name] = { ...defaults(), ...record };
    }
    writeFileSync(tenantFile, JSON.stringify({ tenants: all }));
  };
  writeTenantFile({ ...Object.fromEntries(tenantNames.map((name) => [name, {}])), ...options.records });

  const configFile = join(directory, 'config.yaml');
  writeFileSync(configFile, options.configTemplate ?? 'machineLearning:\n  enabled: false\n');

  let valkeyContainer: StartedTestContainer | undefined;
  let valkey: { host: string; port: number } | undefined;
  if (options.valkey) {
    valkeyContainer = await new GenericContainer(VALKEY_IMAGE)
      .withExposedPorts(6379)
      .withWaitStrategy(Wait.forLogMessage(/Ready to accept connections/))
      .start();
    valkey = { host: valkeyContainer.getHost(), port: valkeyContainer.getMappedPort(6379) };
  }

  const port = await freePort();
  const env: Record<string, string> = {
    PU_SHARED_API: 'true',
    PU_SHARED_BASE_DOMAIN: BASE_DOMAIN,
    PU_SHARED_TENANT_FILE: tenantFile,
    PU_SHARED_CELL: CELL,
    DB_VECTOR_EXTENSION: 'vectorchord',
    PU_SHARED_DB_NAME_TEMPLATE: names.database('{tenant}'),
    PU_SHARED_DB_ROLE_TEMPLATE: names.role('{tenant}'),
    PU_SHARED_MEDIA_ROOT_TEMPLATE: join(directory, 'media', '{storageServer}', '{tenant}'),
    IMMICH_CONFIG_FILE: configFile,
    IMMICH_WORKERS_INCLUDE: 'api',
    IMMICH_HOST: '127.0.0.1',
    IMMICH_PORT: String(port),
    IMMICH_LOG_LEVEL: 'warn',
    // On purpose: the login URL names the first tenant's database. If anything took the
    // database from the URL instead of from the tenant, every tenant would land there.
    DB_URL: loginUrl(names.database(tenantNames[0])),
    ...(valkey && { REDIS_HOSTNAME: valkey.host, REDIS_PORT: String(valkey.port) }),
    ...options.env,
  };
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }

  const { clearEnvCache } = await import('src/repositories/config.repository.js');
  clearEnvCache();

  const { NestFactory } = await import('@nestjs/core');
  const { ApiModule } = await import('src/app.module.js');
  const { configureExpress } = await import('src/app.common.js');
  const { ApiService } = await import('src/services/api.service.js');

  const app = await NestFactory.create<any>(ApiModule, {
    logger: ['error', 'warn'],
    moduleIdGeneratorAlgorithm: 'deep-hash',
    routeConflictPolicy: { duplicate: 'error' },
    routeResolutionStrategy: 'specificity',
  });
  await configureExpress(app, { ssr: ApiService, permitSwaggerWrite: false });

  const request = ({ host, method = 'GET', path, headers = {}, body, agent }: RequestOptions) =>
    new Promise<Response>((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path,
          agent,
          headers: {
            ...(payload && { 'content-type': 'application/json', 'content-length': String(payload.length) }),
            ...headers,
            host,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => void chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json: any;
            try {
              json = JSON.parse(text);
            } catch {
              json = undefined;
            }
            resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
          });
        },
      );
      req.on('error', reject);
      req.end(payload);
    });

  const agents: http.Agent[] = [];
  const keepAliveAgent = () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    agents.push(agent);
    return agent;
  };

  const close = async () => {
    for (const agent of agents) {
      agent.destroy();
    }
    await app.close();
    for (const tenant of Object.values(tenants)) {
      await tenant.db.destroy();
    }
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    clearEnvCache();
    rmSync(directory, { recursive: true, force: true });
    await valkeyContainer?.stop();
  };

  return {
    app,
    port,
    valkey,
    tenants,
    directory,
    loginUrl,
    adminUrl,
    names,
    writeTenantFile,
    request,
    keepAliveAgent,
    close,
  };
};

/** A user with an API key, written straight into a tenant's database. */
export const seedUser = async (
  tenant: SharedTenant,
  user: { id: string; email: string; name: string; apiKey: string; isAdmin?: boolean },
) => {
  const { ClusterGroupRepository } = await import('src/repositories/cluster-group.repository.js');
  const { UserRepository } = await import('src/repositories/user.repository.js');
  const { ApiKeyRepository } = await import('src/repositories/api-key.repository.js');
  const { mediumFactory } = await import('test/medium.factory.js');
  const { Permission } = await import('src/enum.js');

  const clusterGroup = await new ClusterGroupRepository(tenant.db).create();
  await new UserRepository(tenant.db).create(
    mediumFactory.userInsert({
      id: user.id,
      email: user.email,
      name: user.name,
      isAdmin: user.isAdmin ?? false,
      shouldChangePassword: false,
      clusterGroupId: clusterGroup.id,
    }),
  );
  await new ApiKeyRepository(tenant.db).create({
    name: 'key',
    key: hashKey(user.apiKey),
    userId: user.id,
    permissions: [Permission.All],
  });
};

export const seedAlbum = async (
  tenant: SharedTenant,
  album: { id: string; ownerId: string; albumName: string; description: string },
) => {
  const { AlbumRepository } = await import('src/repositories/album.repository.js');
  const { AlbumUserRole } = await import('src/enum.js');
  const { ownerId, ...values } = album;
  await new AlbumRepository(tenant.db).create(values, [], [{ userId: ownerId, role: AlbumUserRole.Owner }], ownerId);
};
