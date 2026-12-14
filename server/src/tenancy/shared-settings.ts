/**
PixelUnion: settings for shared mode, where one API process serves many tenants.

Two switches, both off by default:

- `PU_SHARED_API` turns the API process into a shared one. It has no tenant of its own: the
  tenant comes from each request's Host header, and the database, media root, config, queues
  and socket rooms are chosen from it.
- `PU_SHARED_WORKER` is for a per-tenant worker that runs next to a shared API. It still
  has exactly one tenant (`PU_TENANT_NAME`), one database and one media mount. It only
  changes where its queues live and how it reaches the API's clients.

With both off the server behaves as it always has: one tenant per process.

Parsing is a pure function of the validated env so the rules below can be tested directly.
Anything missing or ambiguous is an error at start-up; shared mode never guesses.
*/

export const TENANT_PLACEHOLDER = '{tenant}';
export const STORAGE_SERVER_PLACEHOLDER = '{storageServer}';

export interface SharedSettingsInput {
  PU_SHARED_API?: boolean;
  PU_SHARED_WORKER?: boolean;
  PU_SHARED_BASE_DOMAIN?: string;
  PU_SHARED_DIRECTORY_PREFIX?: string;
  PU_SHARED_DIRECTORY_MAX_STALE_SECONDS?: number;
  PU_SHARED_DIRECTORY_USERNAME?: string;
  PU_SHARED_DIRECTORY_PASSWORD?: string;
  PU_SHARED_SERVING_STATUSES?: string;
  PU_SHARED_CELL?: string;
  PU_SHARED_DB_NAME_TEMPLATE?: string;
  PU_SHARED_DB_ROLE_TEMPLATE?: string;
  PU_SHARED_DB_MAX_POOLS?: number;
  PU_SHARED_DB_POOL_SIZE?: number;
  PU_SHARED_DB_CONNECTION_IDLE_SECONDS?: number;
  PU_SHARED_DB_POOL_IDLE_SECONDS?: number;
  PU_SHARED_DB_MAX_CONNECTIONS?: number;
  PU_SHARED_MEDIA_ROOT_TEMPLATE?: string;
  PU_SHARED_MEDIA_LOCATION?: string;
  PU_SHARED_SECRETS_DIR?: string;
  PU_SHARED_KEY_PREFIX?: string;
  PU_SHARED_MAX_ACTIVE_TENANTS?: number;
  PU_TENANT_NAME?: string;
  IMMICH_CONFIG_FILE?: string;
}

export interface SharedApiSettings {
  /** Apex domain tenants live under: `<tenant>.<baseDomain>`. */
  baseDomain: string;
  /** The tenant directory on Valkey, written by a controller outside this process. */
  directory: {
    /** Keys are `<prefix>:tenants` and `<prefix>:heartbeat`. */
    prefix: string;
    /** Every tenant is refused once the controller's heartbeat is older than this. */
    maxStaleSeconds: number;
    /** Valkey user that may only read the directory; the `REDIS_*` user when unset. */
    username: string | null;
    password: string | null;
  };
  /** Record statuses that are served; any other status is refused. */
  servingStatuses: ReadonlySet<string>;
  /** The storage server this process serves. Tenants on another one are refused. */
  cell: string;
  /** System config every tenant starts from; the tenant record is laid over it. */
  configTemplateFile: string;
  database: {
    /** Database name for a tenant, e.g. `{tenant}`. */
    nameTemplate: string;
    /** Role the connection switches to for a tenant, e.g. `{tenant}`. */
    roleTemplate: string;
    /** Most tenants with an open pool. Beyond this the least recently used idle pool is closed. */
    maxPools: number;
    /** Connections per tenant pool. */
    poolSize: number;
    /** An idle connection is closed after this long. */
    connectionIdleSeconds: number;
    /** A pool nobody used for this long is closed. */
    poolIdleSeconds: number;
    /** Ceiling over all pools of this process; keep it under the server's max_connections. */
    maxConnections: number;
  };
  storage: {
    /** Where a tenant's files are on this host, e.g. `/srv/{storageServer}/{tenant}`. */
    rootTemplate: string;
    /** The prefix stored paths carry; it is what a tenant's own worker mounts. */
    mediaLocation: string;
  };
  /** Directory with per-tenant secret files: `<dir>/<tenant>/<name>`. */
  secretsDir: string | null;
  /** How many tenants keep their caches (config, queues, activation) at once. */
  maxActiveTenants: number;
}

export interface SharedWorkerSettings {
  tenant: string;
}

export interface SharedSettings {
  /** Set when this process is a shared API. */
  api: SharedApiSettings | null;
  /** Set when this process is a tenant's worker next to a shared API. */
  worker: SharedWorkerSettings | null;
  /** Leading part of every key and channel on the shared Valkey: `<keyPrefix>:{<tenant>}:...`. */
  keyPrefix: string;
}

/** The same pattern the ingress and the front door hold tenant names to: one DNS label. */
export const TENANT_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const isTenantName = (value: unknown): value is string =>
  typeof value === 'string' && TENANT_NAME_PATTERN.test(value);

const KEY_PREFIX_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const STATUS_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
// A DNS name with at least one label; a tenant is exactly one label in front of it.
const BASE_DOMAIN_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
// Database and role names are quoted when used, but keep them to what a name can sanely be.
const IDENTIFIER_TEMPLATE_PATTERN = /^[A-Za-z0-9_-]*\{tenant\}[A-Za-z0-9_-]*$/;

const fail = (message: string): never => {
  throw new Error(`Invalid shared mode settings: ${message}`);
};

const required = <T>(name: string, value: T | undefined | null | ''): T => {
  if (value === undefined || value === null || (typeof value === 'string' && value.length === 0)) {
    return fail(`${name} is required`);
  }
  return value as T;
};

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

/**
A template that does not name the tenant would send every tenant to the same database or the
same folder, and nothing would fail. So the placeholder is mandatory, exactly once.
*/
const tenantTemplate = (name: string, value: string) => {
  if (count(value, TENANT_PLACEHOLDER) !== 1) {
    fail(`${name} must contain ${TENANT_PLACEHOLDER} exactly once`);
  }
  return value;
};

export const fillTemplate = (template: string, values: { tenant: string; storageServer?: string }) => {
  if (!isTenantName(values.tenant)) {
    throw new Error('Refusing to fill a template with an unvalidated tenant name');
  }
  let result = template.replace(TENANT_PLACEHOLDER, () => values.tenant);
  if (result.includes(STORAGE_SERVER_PLACEHOLDER)) {
    if (!values.storageServer || !TENANT_NAME_PATTERN.test(values.storageServer)) {
      throw new Error('Refusing to fill a template with an unvalidated storage server name');
    }
    const { storageServer } = values;
    result = result.replaceAll(STORAGE_SERVER_PLACEHOLDER, () => storageServer);
  }
  return result;
};

/** `tenant:{alpha}`: the braces keep one tenant's keys in one slot if the Valkey is ever clustered. */
export const tenantKeyPrefix = (keyPrefix: string, tenant: string) => {
  if (!isTenantName(tenant)) {
    throw new Error('Refusing to build a key prefix from an unvalidated tenant name');
  }
  return `${keyPrefix}:{${tenant}}`;
};

/** BullMQ prefix of one tenant's queues: `tenant:{alpha}:bull`. The API and the tenant's worker must agree on it. */
export const tenantQueuePrefix = (keyPrefix: string, tenant: string) => `${tenantKeyPrefix(keyPrefix, tenant)}:bull`;

/**
Two channels per tenant on the shared Valkey. `api` carries what the tenant's worker (and other
API replicas) tell the API; `worker` carries what the API tells the tenant's worker. Whoever can
publish on a tenant's channel can only reach that tenant: the receiver takes the tenant from the
channel name, never from the message.
*/
export type TenantEventDirection = 'api' | 'worker';

export const tenantEventChannel = (keyPrefix: string, tenant: string, to: TenantEventDirection) =>
  `${tenantKeyPrefix(keyPrefix, tenant)}:events:${to}`;

/** Pattern for PSUBSCRIBE that matches every tenant's `api` channel. Parse matches with `tenantFromEventChannel`. */
export const apiEventChannelPattern = (keyPrefix: string) => `${keyPrefix}:{*}:events:api`;

/** The tenant a channel belongs to, or null when the name is not exactly one tenant's channel for that direction. */
export const tenantFromEventChannel = (keyPrefix: string, channel: string, to: TenantEventDirection): string | null => {
  const head = `${keyPrefix}:{`;
  const tail = `}:events:${to}`;
  if (!channel.startsWith(head) || !channel.endsWith(tail)) {
    return null;
  }
  const tenant = channel.slice(head.length, channel.length - tail.length);
  return isTenantName(tenant) ? tenant : null;
};

export const parseSharedSettings = (dto: SharedSettingsInput, { workers }: { workers: string[] }): SharedSettings => {
  const isApi = dto.PU_SHARED_API ?? false;
  const isWorker = dto.PU_SHARED_WORKER ?? false;

  const keyPrefix = dto.PU_SHARED_KEY_PREFIX || 'tenant';
  if (!KEY_PREFIX_PATTERN.test(keyPrefix)) {
    fail('PU_SHARED_KEY_PREFIX must be lowercase letters, digits, "-" or "_"');
  }

  if (isApi && isWorker) {
    fail('PU_SHARED_API and PU_SHARED_WORKER cannot both be set: a process is one or the other');
  }

  let api: SharedApiSettings | null = null;
  if (isApi) {
    // A shared process has no tenant, so it cannot run the jobs or the maintenance mode of one.
    if (workers.length !== 1 || workers[0] !== 'api') {
      fail('PU_SHARED_API needs IMMICH_WORKERS_INCLUDE=api: only the API worker can run shared');
    }
    if (dto.PU_TENANT_NAME) {
      fail('PU_TENANT_NAME must not be set with PU_SHARED_API: a shared process has no tenant of its own');
    }

    const baseDomain = required('PU_SHARED_BASE_DOMAIN', dto.PU_SHARED_BASE_DOMAIN).toLowerCase();
    if (!BASE_DOMAIN_PATTERN.test(baseDomain)) {
      fail('PU_SHARED_BASE_DOMAIN must be a domain name');
    }

    const nameTemplate = tenantTemplate('PU_SHARED_DB_NAME_TEMPLATE', dto.PU_SHARED_DB_NAME_TEMPLATE || '{tenant}');
    const roleTemplate = tenantTemplate('PU_SHARED_DB_ROLE_TEMPLATE', dto.PU_SHARED_DB_ROLE_TEMPLATE || '{tenant}');
    for (const [name, value] of [
      ['PU_SHARED_DB_NAME_TEMPLATE', nameTemplate],
      ['PU_SHARED_DB_ROLE_TEMPLATE', roleTemplate],
    ]) {
      if (!IDENTIFIER_TEMPLATE_PATTERN.test(value)) {
        fail(`${name} may only contain letters, digits, "-", "_" and ${TENANT_PLACEHOLDER}`);
      }
    }

    const rootTemplate = tenantTemplate(
      'PU_SHARED_MEDIA_ROOT_TEMPLATE',
      required('PU_SHARED_MEDIA_ROOT_TEMPLATE', dto.PU_SHARED_MEDIA_ROOT_TEMPLATE),
    );
    // The tenant has to be a whole path segment, or `/srv/{tenant}` and `/srv/{tenant}2` could overlap.
    if (!rootTemplate.split('/').includes(TENANT_PLACEHOLDER)) {
      fail(`PU_SHARED_MEDIA_ROOT_TEMPLATE must have ${TENANT_PLACEHOLDER} as a whole path segment`);
    }
    // Anything else in braces would be kept literally in the path, e.g. a misspelt placeholder.
    if (/[{}]/.test(rootTemplate.replaceAll(TENANT_PLACEHOLDER, '').replaceAll(STORAGE_SERVER_PLACEHOLDER, ''))) {
      fail(
        `PU_SHARED_MEDIA_ROOT_TEMPLATE may only use ${TENANT_PLACEHOLDER} and ${STORAGE_SERVER_PLACEHOLDER} in braces`,
      );
    }
    if (rootTemplate.split('/').includes('..')) {
      fail('PU_SHARED_MEDIA_ROOT_TEMPLATE must not contain ".."');
    }

    const mediaLocation = (dto.PU_SHARED_MEDIA_LOCATION || '/data').replace(/\/+$/, '');
    if (!mediaLocation.startsWith('/') || mediaLocation.split('/').includes('..')) {
      fail('PU_SHARED_MEDIA_LOCATION must be an absolute path');
    }

    const maxPools = dto.PU_SHARED_DB_MAX_POOLS ?? 256;
    const poolSize = dto.PU_SHARED_DB_POOL_SIZE ?? 4;
    const maxConnections = dto.PU_SHARED_DB_MAX_CONNECTIONS ?? 400;
    if (maxConnections < poolSize) {
      fail('PU_SHARED_DB_MAX_CONNECTIONS must be at least PU_SHARED_DB_POOL_SIZE');
    }

    // The directory must not sit under the tenants' prefix: a worker may write its own keys
    // there, and must never be able to write its own record.
    const directoryPrefix = dto.PU_SHARED_DIRECTORY_PREFIX || 'directory';
    if (!KEY_PREFIX_PATTERN.test(directoryPrefix)) {
      fail('PU_SHARED_DIRECTORY_PREFIX must be lowercase letters, digits, "-" or "_"');
    }
    if (directoryPrefix === keyPrefix) {
      fail('PU_SHARED_DIRECTORY_PREFIX must differ from PU_SHARED_KEY_PREFIX');
    }

    // One without the other would be mixed with the REDIS_* credentials: a login nobody configured.
    if (Boolean(dto.PU_SHARED_DIRECTORY_USERNAME) !== Boolean(dto.PU_SHARED_DIRECTORY_PASSWORD)) {
      fail('PU_SHARED_DIRECTORY_USERNAME and PU_SHARED_DIRECTORY_PASSWORD must be set together');
    }

    const servingStatuses = (dto.PU_SHARED_SERVING_STATUSES ?? 'active,trialing,past_due')
      .split(',')
      .map((status) => status.trim())
      .filter((status) => status.length > 0);
    if (servingStatuses.length === 0 || servingStatuses.some((status) => !STATUS_PATTERN.test(status))) {
      fail('PU_SHARED_SERVING_STATUSES must be a comma-separated list of lowercase statuses');
    }

    api = {
      baseDomain,
      directory: {
        prefix: directoryPrefix,
        maxStaleSeconds: dto.PU_SHARED_DIRECTORY_MAX_STALE_SECONDS ?? 600,
        username: dto.PU_SHARED_DIRECTORY_USERNAME || null,
        password: dto.PU_SHARED_DIRECTORY_PASSWORD || null,
      },
      servingStatuses: new Set(servingStatuses),
      cell: required('PU_SHARED_CELL', dto.PU_SHARED_CELL),
      configTemplateFile: required('IMMICH_CONFIG_FILE', dto.IMMICH_CONFIG_FILE),
      database: {
        nameTemplate,
        roleTemplate,
        maxPools,
        poolSize,
        connectionIdleSeconds: dto.PU_SHARED_DB_CONNECTION_IDLE_SECONDS ?? 30,
        poolIdleSeconds: dto.PU_SHARED_DB_POOL_IDLE_SECONDS ?? 300,
        maxConnections,
      },
      storage: { rootTemplate, mediaLocation },
      secretsDir: dto.PU_SHARED_SECRETS_DIR || null,
      maxActiveTenants: dto.PU_SHARED_MAX_ACTIVE_TENANTS ?? 1024,
    };

    if (!TENANT_NAME_PATTERN.test(api.cell)) {
      fail('PU_SHARED_CELL must be a single lowercase name');
    }
  }

  let worker: SharedWorkerSettings | null = null;
  if (isWorker) {
    if (workers.includes('api')) {
      fail('PU_SHARED_WORKER needs IMMICH_WORKERS_EXCLUDE=api: the API of this tenant is the shared one');
    }
    const tenant = required('PU_TENANT_NAME', dto.PU_TENANT_NAME);
    if (!isTenantName(tenant)) {
      fail('PU_TENANT_NAME is not a valid tenant name');
    }
    worker = { tenant };
  }

  return { api, worker, keyPrefix };
};
