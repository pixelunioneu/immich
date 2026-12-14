import { parseSharedSettings } from 'src/tenancy/shared-settings.js';
import { currentTenant } from 'src/tenancy/tenant-context.js';
import { TenantDirectoryUnavailableError, parseTenantRecord } from 'src/tenancy/tenant-directory.js';
import { TenantRefusedError, TenantRegistry } from 'src/tenancy/tenant-registry.js';
import type { TenantRecord } from 'src/tenancy/tenant.js';

const settings = parseSharedSettings(
  {
    PU_SHARED_API: true,
    PU_SHARED_BASE_DOMAIN: 'example.test',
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

  it('refuses a tenant whose database name or role would be over the 63 bytes Postgres keeps', async () => {
    // `role-` is the longer prefix: 58 characters make exactly 63 bytes, 59 make 64.
    const fits = 'a'.repeat(58);
    const over = 'a'.repeat(59);
    const { registry } = setup([record(fits), record(over)]);
    await expect(registry.resolve(fits)).resolves.toMatchObject({ role: `role-${fits}`, database: `db-${fits}` });
    const error = await refusal(registry.resolve(over));
    expect(error.reason).toBe('identifier_too_long');
  });

  it('refuses an over-long identifier before touching storage, even for a tenant that would otherwise be refused', async () => {
    const over = 'a'.repeat(59);
    const { registry, fs } = setup([record(over), record('beta', { status: 'suspended' })]);
    const error = await refusal(registry.resolve(over));
    expect(error.reason).toBe('identifier_too_long');
    expect(fs.realpath).not.toHaveBeenCalled();
    expect(fs.isDirectory).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown tenant', 'gamma', 404, 'unknown'],
    ['an invalid name', '../alpha', 404, 'invalid_name'],
    ['a tenant of another cell', 'elsewhere', 421, 'other_cell'],
    ['a tenant on another version', 'older', 421, 'other_version'],
    ['a tenant without a storage server', 'nowhere', 421, 'other_cell'],
    ['a tenant without a version', 'unversioned', 421, 'other_version'],
    ['a tenant that is not active', 'paused', 503, 'not_active'],
    ['a tenant in maintenance', 'maintained', 503, 'not_active'],
  ])('refuses %s', async (_name, tenant, status, reason) => {
    const { registry } = setup([
      record('elsewhere', { storageServer: 'cell2' }),
      record('older', { version: '1.2.2' }),
      record('nowhere', { storageServer: undefined }),
      record('unversioned', { version: undefined }),
      record('paused', { status: 'canceled' }),
      record('maintained', { status: 'maintenance' }),
    ]);
    expect(await refusal(registry.resolve(tenant))).toMatchObject({ status, reason });
  });

  it.each(['active', 'trialing', 'past_due'])('serves a tenant that is %s', async (status) => {
    const { registry } = setup([record('alpha', { status })]);
    await expect(registry.resolve('alpha')).resolves.toMatchObject({ name: 'alpha' });
  });

  it('refuses every tenant while the directory cannot answer', async () => {
    const failing = new TenantRegistry({
      settings,
      keyPrefix: 'tenant',
      serverVersion: '1.2.3',
      directory: { get: () => Promise.reject(new TenantDirectoryUnavailableError('stale')) },
    });
    expect(await refusal(failing.resolve('alpha'))).toMatchObject({ status: 503, reason: 'directory_unavailable' });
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
    // two lookups per activation: the fixed directory of the template, and the tenant's root
    expect(fs.realpath).toHaveBeenCalledTimes(2);
  });

  it('refuses at once when the record changes to something it does not serve', async () => {
    const { registry, map } = setup([record('alpha')]);
    await registry.resolve('alpha');
    map.set('alpha', record('alpha', { status: 'unpaid' }));
    expect(await refusal(registry.resolve('alpha'))).toMatchObject({ reason: 'not_active' });
    map.delete('alpha');
    expect(await refusal(registry.resolve('alpha'))).toMatchObject({ reason: 'unknown' });
  });

  it('remembers a refusal briefly, then checks again', async () => {
    const { registry, fs } = setup([record('alpha')]);
    fs.isDirectory.mockResolvedValueOnce(false);
    await refusal(registry.resolve('alpha'));
    await refusal(registry.resolve('alpha'));
    // two lookups per activation: the fixed directory of the template, and the tenant's root
    expect(fs.realpath).toHaveBeenCalledTimes(2);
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
    // two lookups per activation: the fixed directory of the template, and the tenant's root
    expect(fs.realpath).toHaveBeenCalledTimes(2);
  });
});

describe('directory record', () => {
  it('reads a record and fills the optional fields', () => {
    expect(
      parseTenantRecord('alpha', JSON.stringify({ status: 'active', storageServer: 'cell1', version: '1.2.3' })),
    ).toEqual({ name: 'alpha', status: 'active', storageServer: 'cell1', version: '1.2.3', quotaGb: null });
  });

  it('keeps a record without a storage server or a version, to be refused later', () => {
    expect(parseTenantRecord('alpha', JSON.stringify({ status: 'active' }))).toEqual({
      name: 'alpha',
      status: 'active',
      quotaGb: null,
    });
  });

  it.each([
    ['an invalid tenant name', 'Al/pha', { status: 'active' }],
    ['a record without a status', 'alpha', { storageServer: 'c', version: '1' }],
    ['an empty storage server', 'alpha', { status: 'active', storageServer: '' }],
    ['a negative quota', 'alpha', { status: 'active', quotaGb: -1 }],
  ])('refuses %s', (_name, name, contents) => {
    expect(() => parseTenantRecord(name, JSON.stringify(contents))).toThrow();
  });

  it('refuses what is not JSON', () => {
    expect(() => parseTenantRecord('alpha', '{')).toThrow();
  });

  describe('the media root of a tenant', () => {
    it('is refused when it, or a directory on the way to it, is a symbolic link that leads elsewhere', async () => {
      const { registry, fs } = setup([record('alpha'), record('beta')]);
      // /srv itself may be a link (the operator's choice); what is under it may not
      fs.realpath.mockImplementation((path: string) =>
        Promise.resolve(
          path === '/srv'
            ? '/mnt/volume'
            : path === '/srv/cell1/alpha'
              ? '/mnt/volume/cell1/beta'
              : path.replace(/^\/srv/, '/mnt/volume'),
        ),
      );
      expect(await refusal(registry.resolve('alpha'))).toMatchObject({ status: 503, reason: 'storage_unavailable' });
      await expect(registry.resolve('beta')).resolves.toMatchObject({ mediaRoot: '/mnt/volume/cell1/beta' });
    });

    it('is refused when it is a link to a place that only looks the same under another name', async () => {
      const { registry, fs } = setup([record('alpha')]);
      fs.realpath.mockImplementation((path: string) =>
        Promise.resolve(path === '/srv/cell1/alpha' ? '/srv/cell1/alpha-old' : path),
      );
      expect(await refusal(registry.resolve('alpha'))).toMatchObject({ reason: 'storage_unavailable' });
    });
  });

  describe('telling who is refused', () => {
    it.each([
      ['removed', undefined, 'unknown'],
      ['suspended', { status: 'suspended' }, 'not_active'],
      ['moved to another cell', { storageServer: 'cell2' }, 'other_cell'],
      ['moved to another version', { version: '9.9.9' }, 'other_version'],
    ])('tells a listener when a tenant is %s, each time it is refused', async (_name, change, reason) => {
      const { registry, map } = setup([record('alpha')]);
      const seen: [string, string][] = [];
      registry.onRefused((name, why) => {
        seen.push([name, why]);
      });
      await registry.resolve('alpha');
      expect(seen).toEqual([]);

      if (change) {
        map.set('alpha', record('alpha', change));
      } else {
        map.delete('alpha');
      }
      await refusal(registry.resolve('alpha'));
      await refusal(registry.resolve('alpha'));
      expect(seen).toEqual([
        ['alpha', reason],
        ['alpha', reason],
      ]);
    });

    it('does not tell about a refusal that is a failure of the moment, or about a name that is no tenant', async () => {
      const { registry, fs } = setup([record('alpha')]);
      const listener = vi.fn();
      registry.onRefused(listener);
      fs.realpath.mockRejectedValue(new Error('gone'));
      await refusal(registry.resolve('alpha'));
      await refusal(registry.resolve('Not A Tenant'));
      expect(listener).not.toHaveBeenCalled();
    });

    it('stops telling a listener that unsubscribed, and survives one that throws', async () => {
      const { registry } = setup([]);
      const failing = vi.fn(() => {
        throw new Error('boom');
      });
      const quiet = vi.fn();
      registry.onRefused(failing);
      const off = registry.onRefused(quiet);
      off();
      await refusal(registry.resolve('alpha'));
      expect(failing).toHaveBeenCalledTimes(1);
      expect(quiet).not.toHaveBeenCalled();
    });
  });
});
