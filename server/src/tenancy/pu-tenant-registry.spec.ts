import { parseSharedSettings } from 'src/tenancy/shared-settings.js';
import { currentTenant } from 'src/tenancy/tenant-context.js';
import { parseTenantFile } from 'src/tenancy/tenant-directory.js';
import { TenantRefusedError, TenantRegistry } from 'src/tenancy/tenant-registry.js';
import type { TenantRecord } from 'src/tenancy/tenant.js';

const settings = parseSharedSettings(
  {
    PU_SHARED_API: true,
    PU_SHARED_BASE_DOMAIN: 'example.test',
    PU_SHARED_TENANT_FILE: '/etc/tenants.json',
    PU_SHARED_CELL: 'cell1',
    PU_SHARED_DB_NAME_TEMPLATE: 'db-{tenant}',
    PU_SHARED_DB_ROLE_TEMPLATE: 'role-{tenant}',
    PU_SHARED_MEDIA_ROOT_TEMPLATE: '/srv/{storageServer}/{tenant}',
    PU_SHARED_MAX_ACTIVE_TENANTS: 2,
    IMMICH_CONFIG_FILE: '/etc/config.yaml',
  },
  { workers: ['api'] },
).api!;

const record = (name: string, overrides: Partial<TenantRecord> = {}): TenantRecord =>
  Object.freeze({
    name,
    status: 'active',
    storageServer: 'cell1',
    version: '1.2.3',
    quotaGb: 10,
    idp: true,
    ...overrides,
  });

const setup = (records: TenantRecord[]) => {
  const map = new Map(records.map((item) => [item.name, item]));
  const fs = {
    realpath: vi.fn((path: string) => Promise.resolve(`/real${path}`)),
    isDirectory: vi.fn(() => Promise.resolve(true)),
  };
  const registry = new TenantRegistry({
    settings,
    keyPrefix: 'tenant',
    serverVersion: '1.2.3',
    directory: { get: (name) => Promise.resolve(map.get(name)) },
    refusalTtlMs: 20,
    fs,
  });
  return { registry, map, fs };
};

const refusal = async (promise: Promise<unknown>) => {
  let error: unknown;
  try {
    await promise;
  } catch (error_) {
    error = error_;
  }
  expect(error).toBeInstanceOf(TenantRefusedError);
  return error as TenantRefusedError;
};

describe('tenant registry', () => {
  it('derives everything from the tenant name once', async () => {
    const { registry } = setup([record('alpha')]);
    await expect(registry.resolve('alpha')).resolves.toMatchObject({
      name: 'alpha',
      database: 'db-alpha',
      role: 'role-alpha',
      mediaRoot: '/real/srv/cell1/alpha',
      mediaLocation: '/data',
      keyPrefix: 'tenant:{alpha}',
      externalDomain: 'https://alpha.example.test',
    });
  });

  it.each([
    ['an unknown tenant', 'gamma', 404, 'unknown'],
    ['an invalid name', '../alpha', 404, 'invalid_name'],
    ['a tenant of another cell', 'elsewhere', 421, 'other_cell'],
    ['a tenant on another version', 'older', 421, 'other_version'],
    ['a tenant that is not active', 'paused', 503, 'not_active'],
  ])('refuses %s', async (_name, tenant, status, reason) => {
    const { registry } = setup([
      record('elsewhere', { storageServer: 'cell2' }),
      record('older', { version: '1.2.2' }),
      record('paused', { status: 'suspended' }),
    ]);
    expect(await refusal(registry.resolve(tenant))).toMatchObject({ status, reason });
  });

  it('refuses a tenant whose storage is not there', async () => {
    const { registry, fs } = setup([record('alpha')]);
    fs.realpath.mockRejectedValue(new Error('ENOENT'));
    expect(await refusal(registry.resolve('alpha'))).toMatchObject({ status: 503, reason: 'storage_unavailable' });
  });

  it('runs the checks inside the tenant context and refuses on a failure', async () => {
    const { registry } = setup([record('alpha'), record('beta')]);
    const seen: string[] = [];
    registry.addCheck({
      name: 'probe',
      run: (tenant) => {
        seen.push(`${tenant.name}:${currentTenant().name}`);
        return tenant.name === 'beta' ? Promise.reject(new Error('broken')) : Promise.resolve();
      },
    });

    await expect(registry.resolve('alpha')).resolves.toMatchObject({ name: 'alpha' });
    expect(await refusal(registry.resolve('beta'))).toMatchObject({ status: 503, reason: 'check_failed:probe' });
    expect(seen).toEqual(['alpha:alpha', 'beta:beta']);
  });

  it('activates a tenant once, also for requests that arrive together', async () => {
    const { registry, fs } = setup([record('alpha')]);
    const [first, second] = await Promise.all([registry.resolve('alpha'), registry.resolve('alpha')]);
    expect(await registry.resolve('alpha')).toBe(first);
    expect(second).toBe(first);
    expect(fs.realpath).toHaveBeenCalledTimes(1);
  });

  it('refuses at once when the record changes to something it does not serve', async () => {
    const { registry, map } = setup([record('alpha')]);
    await registry.resolve('alpha');
    map.set('alpha', record('alpha', { status: 'suspended' }));
    expect(await refusal(registry.resolve('alpha'))).toMatchObject({ reason: 'not_active' });
    map.delete('alpha');
    expect(await refusal(registry.resolve('alpha'))).toMatchObject({ reason: 'unknown' });
  });

  it('remembers a refusal briefly, then checks again', async () => {
    const { registry, fs } = setup([record('alpha')]);
    fs.isDirectory.mockResolvedValueOnce(false);
    await refusal(registry.resolve('alpha'));
    await refusal(registry.resolve('alpha'));
    expect(fs.realpath).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await expect(registry.resolve('alpha')).resolves.toMatchObject({ name: 'alpha' });
  });

  it('forgets the least recently used tenant when there are too many', async () => {
    const { registry, fs } = setup([record('alpha'), record('beta'), record('gamma')]);
    await registry.resolve('alpha');
    await registry.resolve('beta');
    await registry.resolve('alpha');
    await registry.resolve('gamma');
    fs.realpath.mockClear();
    await registry.resolve('alpha');
    expect(fs.realpath).not.toHaveBeenCalled();
    await registry.resolve('beta');
    expect(fs.realpath).toHaveBeenCalledTimes(1);
  });
});

describe('tenant file', () => {
  it('reads records and fills the optional fields', () => {
    const records = parseTenantFile(
      JSON.stringify({ tenants: { alpha: { status: 'active', storageServer: 'cell1', version: '1.2.3' } } }),
    );
    expect(records.get('alpha')).toEqual({
      name: 'alpha',
      status: 'active',
      storageServer: 'cell1',
      version: '1.2.3',
      quotaGb: null,
      idp: false,
    });
  });

  it.each([
    ['an invalid tenant name', { tenants: { 'Al/pha': { status: 'active', storageServer: 'c', version: '1' } } }],
    ['a record without a version', { tenants: { alpha: { status: 'active', storageServer: 'c' } } }],
    ['a negative quota', { tenants: { alpha: { status: 'active', storageServer: 'c', version: '1', quotaGb: -1 } } }],
    ['no tenants key', {}],
  ])('refuses %s', (_name, contents) => {
    expect(() => parseTenantFile(JSON.stringify(contents))).toThrow();
  });
});
