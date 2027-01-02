import { EnvSchema } from 'src/dtos/env.dto.js';
import { isSharedApi } from 'src/tenancy/shared-mode.js';
import {
  apiEventChannelPattern,
  fillTemplate,
  parseSharedSettings,
  tenantEventChannel,
  tenantFromEventChannel,
  tenantKeyPrefix,
  tenantQueuePrefix,
} from 'src/tenancy/shared-settings.js';
import { tenantFromHost } from 'src/tenancy/tenant.js';

const api = {
  PU_SHARED_API: true,
  PU_SHARED_BASE_DOMAIN: 'Example.Test',
  PU_SHARED_CELL: 'cell1',
  PU_SHARED_MEDIA_ROOT_TEMPLATE: '/srv/{storageServer}/{tenant}/files',
  IMMICH_CONFIG_FILE: '/etc/config.yaml',
};
const apiWorkers = { workers: ['api'] };

describe('shared mode settings', () => {
  it('is off by default', () => {
    expect(parseSharedSettings({}, { workers: ['api', 'microservices'] })).toEqual({
      api: null,
      worker: null,
      keyPrefix: 'tenant',
    });
  });

  it('reads the API settings with neutral defaults', () => {
    const { api: settings } = parseSharedSettings(api, apiWorkers);
    expect(settings).toMatchObject({
      baseDomain: 'example.test',
      cell: 'cell1',
      configTemplateFile: '/etc/config.yaml',
      database: { nameTemplate: '{tenant}', roleTemplate: '{tenant}' },
      storage: { rootTemplate: '/srv/{storageServer}/{tenant}/files', mediaLocation: '/data' },
      secretsDir: null,
      directory: { prefix: 'directory', maxStaleSeconds: 600, username: null, password: null },
      servingStatuses: new Set(['active', 'trialing', 'past_due']),
    });
  });

  it.each([
    ['PU_SHARED_BASE_DOMAIN', undefined],
    ['PU_SHARED_CELL', undefined],
    ['PU_SHARED_MEDIA_ROOT_TEMPLATE', undefined],
    ['IMMICH_CONFIG_FILE', undefined],
  ])('requires %s', (key, value) => {
    expect(() => parseSharedSettings({ ...api, [key]: value }, apiWorkers)).toThrow(key);
  });

  it.each([
    ['a database template without the tenant', { PU_SHARED_DB_NAME_TEMPLATE: 'immich' }],
    ['a database template with the tenant twice', { PU_SHARED_DB_NAME_TEMPLATE: '{tenant}-{tenant}' }],
    ['a database template with a quote', { PU_SHARED_DB_NAME_TEMPLATE: '{tenant}"; drop' }],
    ['a role template without the tenant', { PU_SHARED_DB_ROLE_TEMPLATE: 'shared' }],
    ['a media root without the tenant', { PU_SHARED_MEDIA_ROOT_TEMPLATE: '/srv/files' }],
    ['a media root where the tenant is part of a segment', { PU_SHARED_MEDIA_ROOT_TEMPLATE: '/srv/t-{tenant}' }],
    ['a media root with an unknown placeholder', { PU_SHARED_MEDIA_ROOT_TEMPLATE: '/srv/{foo}/{tenant}' }],
    ['a media root with a misspelt placeholder', { PU_SHARED_MEDIA_ROOT_TEMPLATE: '/srv/{storageserver}/{tenant}' }],
    ['a media root with a stray brace', { PU_SHARED_MEDIA_ROOT_TEMPLATE: '/srv/{tenant}/}' }],
    ['a media root with ..', { PU_SHARED_MEDIA_ROOT_TEMPLATE: '/srv/../{tenant}' }],
    ['a base domain with a path', { PU_SHARED_BASE_DOMAIN: 'example.test/x' }],
    ['a key prefix with a brace', { PU_SHARED_KEY_PREFIX: 't{' }],
    ['a connection ceiling below one pool', { PU_SHARED_DB_MAX_CONNECTIONS: 1, PU_SHARED_DB_POOL_SIZE: 4 }],
    ['a directory prefix with a colon', { PU_SHARED_DIRECTORY_PREFIX: 'a:b' }],
    ['the directory under the tenant prefix', { PU_SHARED_DIRECTORY_PREFIX: 'tenant' }],
    ['a directory user without a password', { PU_SHARED_DIRECTORY_USERNAME: 'reader' }],
    ['a directory password without a user', { PU_SHARED_DIRECTORY_PASSWORD: 'pw' }],
    ['no serving statuses', { PU_SHARED_SERVING_STATUSES: ' , ' }],
    ['a serving status with a space', { PU_SHARED_SERVING_STATUSES: 'active,past due' }],
  ])('refuses %s', (_name, override) => {
    expect(() => parseSharedSettings({ ...api, ...override }, apiWorkers)).toThrow(/Invalid shared mode settings/);
  });

  it('reads the directory and the serving statuses', () => {
    const { api: settings } = parseSharedSettings(
      {
        ...api,
        PU_SHARED_DIRECTORY_PREFIX: 'dir',
        PU_SHARED_DIRECTORY_MAX_STALE_SECONDS: 60,
        PU_SHARED_DIRECTORY_USERNAME: 'reader',
        PU_SHARED_DIRECTORY_PASSWORD: 'pw',
        PU_SHARED_SERVING_STATUSES: ' active , grace ',
      },
      apiWorkers,
    );
    expect(settings?.directory).toEqual({ prefix: 'dir', maxStaleSeconds: 60, username: 'reader', password: 'pw' });
    expect([...settings!.servingStatuses]).toEqual(['active', 'grace']);
  });

  it('only lets the API worker run shared', () => {
    expect(() => parseSharedSettings(api, { workers: ['api', 'microservices'] })).toThrow(/IMMICH_WORKERS_INCLUDE=api/);
    expect(() => parseSharedSettings(api, { workers: ['microservices'] })).toThrow(/IMMICH_WORKERS_INCLUDE=api/);
  });

  it('refuses a shared API that also names a tenant of its own', () => {
    expect(() => parseSharedSettings({ ...api, PU_TENANT_NAME: 'alpha' }, apiWorkers)).toThrow(/PU_TENANT_NAME/);
  });

  it('reads the worker settings', () => {
    const settings = parseSharedSettings(
      { PU_SHARED_WORKER: true, PU_TENANT_NAME: 'alpha' },
      { workers: ['microservices'] },
    );
    expect(settings).toEqual({ api: null, worker: { tenant: 'alpha' }, keyPrefix: 'tenant' });
  });

  it.each([
    ['without a tenant', { PU_SHARED_WORKER: true }, ['microservices']],
    ['with an invalid tenant', { PU_SHARED_WORKER: true, PU_TENANT_NAME: 'Alpha_1' }, ['microservices']],
    ['that also runs the API', { PU_SHARED_WORKER: true, PU_TENANT_NAME: 'alpha' }, ['api', 'microservices']],
    ['that is also a shared API', { ...api, PU_SHARED_WORKER: true }, ['api']],
  ])('refuses a worker %s', (_name, dto, workers) => {
    expect(() => parseSharedSettings(dto, { workers })).toThrow(/Invalid shared mode settings/);
  });
});

/** Hot paths read the switch straight from the environment; start-up reads it through the env schema. */
describe('the shared mode switch', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ...['true', 'TRUE', 'True', '1', 'yes', 'YES', 'on', 'y', 'enabled'].map((raw) => [raw, true] as const),
    ...['false', 'FALSE', '0', 'no', 'off', 'n', 'disabled'].map((raw) => [raw, false] as const),
  ])('reads %j as %s at start-up and on hot paths', (raw, expected) => {
    vi.stubEnv('PU_SHARED_API', raw);
    expect(EnvSchema.parse({ PU_SHARED_API: raw }).PU_SHARED_API).toBe(expected);
    expect(isSharedApi()).toBe(expected);
  });

  it.each(['', 'maybe', '2', 'null', ' true', 'true ', ' 1 ', '\ttrue', 'true\n'])(
    'refuses %j at start-up and reads it as off on hot paths',
    (raw) => {
      vi.stubEnv('PU_SHARED_API', raw);
      expect(EnvSchema.safeParse({ PU_SHARED_API: raw }).success).toBe(false);
      expect(isSharedApi()).toBe(false);
    },
  );

  it('refuses an empty worker switch', () => {
    expect(EnvSchema.safeParse({ PU_SHARED_WORKER: '' }).success).toBe(false);
  });
});

describe('secrets in start-up errors', () => {
  const secret = 'Zx9-HUNTER-secret-pw';

  it('does not print the directory password in a settings error', () => {
    let message = '';
    try {
      parseSharedSettings({ ...api, PU_SHARED_DIRECTORY_PASSWORD: secret, PU_SHARED_CELL: 'Bad Cell' }, apiWorkers);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/Invalid shared mode settings/);
    expect(message).not.toContain(secret);
  });

  it('does not print a value in an env schema error', () => {
    const result = EnvSchema.safeParse({
      PU_SHARED_DIRECTORY_MAX_STALE_SECONDS: secret,
      PU_SHARED_DIRECTORY_PASSWORD: secret,
    });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).not.toContain(secret);
  });
});

describe('fillTemplate', () => {
  it('fills the tenant and the storage server', () => {
    expect(fillTemplate('/srv/{storageServer}/{tenant}', { tenant: 'alpha', storageServer: 's1' })).toBe(
      '/srv/s1/alpha',
    );
  });

  it.each(['../beta', 'a/b', 'Alpha', '', 'a.b', 'a b', '-a', 'a-'])('refuses the tenant name %j', (tenant) => {
    expect(() => fillTemplate('{tenant}', { tenant })).toThrow(/unvalidated/);
  });

  it('refuses a storage server that is not a plain name', () => {
    expect(() => fillTemplate('/srv/{storageServer}/{tenant}', { tenant: 'alpha', storageServer: '../x' })).toThrow();
    expect(() => fillTemplate('/srv/{storageServer}/{tenant}', { tenant: 'alpha' })).toThrow();
  });
});

describe('tenantKeyPrefix', () => {
  it('wraps the tenant in a hash tag', () => {
    expect(tenantKeyPrefix('tenant', 'alpha')).toBe('tenant:{alpha}');
  });

  it('refuses an unvalidated tenant', () => {
    expect(() => tenantKeyPrefix('tenant', 'alpha}:{beta')).toThrow(/unvalidated/);
  });
});

describe('tenantFromHost', () => {
  it.each([
    ['alpha.example.test', 'alpha'],
    ['ALPHA.Example.Test', 'alpha'],
    ['alpha.example.test:8443', 'alpha'],
    ['a-1.example.test', 'a-1'],
  ])('reads %s', (host, expected) => {
    expect(tenantFromHost(host, 'example.test')).toBe(expected);
  });

  it.each([
    undefined,
    '',
    'example.test',
    '.example.test',
    'a.b.example.test',
    'alpha.example.test:65536',
    'alpha.example.test:99999',
    'alpha.example.test.evil.test',
    'alpha.example.test.',
    'alphaexample.test',
    'alpha.other.test',
    'alpha@x.example.test',
    'x/alpha.example.test',
    '-alpha.example.test',
    'alpha-.example.test',
    'al_pha.example.test',
    'alpha.example.test:port',
    'alpha.example.test:1:2',
    '[::1]',
    ['alpha.example.test', 'beta.example.test'],
    `${'a'.repeat(64)}.example.test`,
  ])('refuses %j', (host) => {
    expect(tenantFromHost(host, 'example.test')).toBeNull();
  });
});

describe('tenant queue prefix and event channels', () => {
  it('keeps queues and channels under the tenant key prefix', () => {
    expect(tenantQueuePrefix('tenant', 'alpha')).toBe('tenant:{alpha}:bull');
    expect(tenantEventChannel('tenant', 'alpha', 'api')).toBe('tenant:{alpha}:events:api');
    expect(tenantEventChannel('tenant', 'alpha', 'worker')).toBe('tenant:{alpha}:events:worker');
    expect(apiEventChannelPattern('tenant')).toBe('tenant:{*}:events:api');
  });

  it('takes the tenant from a channel name only when it is exactly one tenant channel', () => {
    expect(tenantFromEventChannel('tenant', 'tenant:{alpha}:events:api', 'api')).toBe('alpha');
    expect(tenantFromEventChannel('tenant', 'tenant:{alpha}:events:worker', 'worker')).toBe('alpha');
    for (const channel of [
      'tenant:{alpha}:events:worker',
      'tenant:{alpha}:events:api:extra',
      'tenant:{alpha}:bull:events:api',
      'tenant:{alpha}:x}:events:api',
      'tenant:{}:events:api',
      'tenant:{Alpha}:events:api',
      'tenant:{alpha.beta}:events:api',
      'other:{alpha}:events:api',
      'xtenant:{alpha}:events:api',
      'tenant:alpha:events:api',
    ]) {
      expect(tenantFromEventChannel('tenant', channel, 'api'), channel).toBeNull();
    }
  });
});
