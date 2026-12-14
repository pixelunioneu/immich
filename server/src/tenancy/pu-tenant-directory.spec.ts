import { TenantDirectoryUnavailableError, ValkeyTenantDirectory } from 'src/tenancy/tenant-directory.js';

const NOW = 1_000_000;

/** A Valkey with one hash and one string, answering the way a pipeline does. */
const fakeValkey = () => {
  const state = {
    tenants: new Map<string, string>(),
    heartbeat: String(NOW) as string | null,
    failure: null as Error | null,
    commandFailure: null as Error | null,
    status: 'wait',
    options: undefined as unknown,
  };
  const client = {
    get status() {
      return state.status;
    },
    connect: vi.fn(() => {
      state.status = 'ready';
      return Promise.resolve();
    }),
    get: vi.fn((key: string) => Promise.resolve(key === '{directory}:heartbeat' ? state.heartbeat : null)),
    on: vi.fn(),
    quit: vi.fn(() => Promise.resolve('OK')),
    disconnect: vi.fn(),
    pipeline: () => {
      const calls: [string, string?][] = [];
      const pipeline = {
        hget: (key: string, field: string) => {
          expect(key).toBe('{directory}:tenants');
          calls.push(['hget', field]);
          return pipeline;
        },
        get: (key: string) => {
          expect(key).toBe('{directory}:heartbeat');
          calls.push(['get']);
          return pipeline;
        },
        exec: () => {
          if (state.failure) {
            return Promise.reject(state.failure);
          }
          return Promise.resolve(
            calls.map(([command, field]) =>
              command === 'hget'
                ? [state.commandFailure, state.commandFailure ? null : (state.tenants.get(field!) ?? null)]
                : [null, state.heartbeat],
            ),
          );
        },
      };
      return pipeline;
    },
  };
  return { state, client };
};

const setup = (overrides: { maxRecords?: number } = {}) => {
  const { state, client } = fakeValkey();
  const onInvalid = vi.fn();
  const onStaleChange = vi.fn();
  let now = NOW;
  const directory = new ValkeyTenantDirectory({
    connection: { host: 'valkey' },
    prefix: 'directory',
    maxStaleMs: 600_000,
    maxRecords: overrides.maxRecords ?? 8,
    onInvalid,
    onStaleChange,
    now: () => now,
    createClient: (options) => {
      state.options = options;
      return client as any;
    },
  });
  return { directory, state, client, onInvalid, onStaleChange, advance: (ms: number) => (now += ms) };
};

const record = (status = 'active') => JSON.stringify({ status, storageServer: 'cell1', version: '1.2.3', quotaGb: 5 });

describe('Valkey tenant directory', () => {
  it('connects lazily, with a short command timeout', () => {
    const { state } = setup();
    expect(state.options).toMatchObject({
      host: 'valkey',
      lazyConnect: true,
      commandTimeout: 500,
      enableOfflineQueue: false,
    });
  });

  it('reads a record on every call', async () => {
    const { directory, state } = setup();
    state.tenants.set('alpha', record());
    await expect(directory.get('alpha')).resolves.toEqual({
      name: 'alpha',
      status: 'active',
      storageServer: 'cell1',
      version: '1.2.3',
      quotaGb: 5,
    });
    state.tenants.set('alpha', record('canceled'));
    await expect(directory.get('alpha')).resolves.toMatchObject({ status: 'canceled' });
  });

  it('hands back the same object while the record is unchanged, a new one once it changes', async () => {
    const { directory, state } = setup();
    state.tenants.set('alpha', record());
    const first = await directory.get('alpha');
    expect(await directory.get('alpha')).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    state.tenants.set('alpha', record('unpaid'));
    const second = await directory.get('alpha');
    expect(second).not.toBe(first);
    expect(await directory.get('alpha')).toBe(second);
  });

  it('forgets a tenant whose record is gone', async () => {
    const { directory, state } = setup();
    state.tenants.set('alpha', record());
    const first = await directory.get('alpha');
    state.tenants.delete('alpha');
    await expect(directory.get('alpha')).resolves.toBeUndefined();
    state.tenants.set('alpha', record());
    expect(await directory.get('alpha')).not.toBe(first);
  });

  it('keeps identity for a bounded number of tenants', async () => {
    const { directory, state } = setup({ maxRecords: 2 });
    for (const name of ['alpha', 'beta', 'gamma']) {
      state.tenants.set(name, record());
    }
    const alpha = await directory.get('alpha');
    const beta = await directory.get('beta');
    await directory.get('alpha');
    await directory.get('gamma');
    expect(await directory.get('alpha')).toBe(alpha);
    expect(await directory.get('beta')).not.toBe(beta);
  });

  it('treats an invalid record as unknown and reports it', async () => {
    const { directory, state, onInvalid } = setup();
    state.tenants.set('alpha', '{"status":');
    state.tenants.set('beta', JSON.stringify({ status: 'active', quotaGb: -1 }));
    await expect(directory.get('alpha')).resolves.toBeUndefined();
    await expect(directory.get('beta')).resolves.toBeUndefined();
    expect(onInvalid).toHaveBeenCalledTimes(2);
  });

  it('reports an invalid record once per tenant and value, and keeps refusing it', async () => {
    const { directory, state, onInvalid } = setup();
    state.tenants.set('alpha', '{"status":');
    for (let i = 0; i < 3; i++) {
      await expect(directory.get('alpha')).resolves.toBeUndefined();
    }
    expect(onInvalid).toHaveBeenCalledOnce();

    state.tenants.set('alpha', '{"status":"x"');
    await expect(directory.get('alpha')).resolves.toBeUndefined();
    expect(onInvalid).toHaveBeenCalledTimes(2);

    // Fixed and broken again: the same value is news again.
    state.tenants.set('alpha', record());
    await expect(directory.get('alpha')).resolves.toBeDefined();
    state.tenants.set('alpha', '{"status":"x"');
    await expect(directory.get('alpha')).resolves.toBeUndefined();
    expect(onInvalid).toHaveBeenCalledTimes(3);
  });

  it('does not keep a huge invalid value in memory, only a bounded fingerprint of it', async () => {
    const { directory, state, onInvalid } = setup();
    const huge = `{"status":"${'x'.repeat(1_000_000)}`;
    state.tenants.set('alpha', huge);
    await directory.get('alpha');
    await directory.get('alpha');
    expect(onInvalid).toHaveBeenCalledOnce();
    const kept = (directory as any).invalid.values().toArray() as string[];
    expect(kept).toHaveLength(1);
    expect(kept[0].length).toBeLessThan(200);
  });

  it('remembers only as many invalid records as it keeps records', async () => {
    const { directory, state, onInvalid } = setup({ maxRecords: 2 });
    for (const name of ['alpha', 'beta', 'gamma']) {
      state.tenants.set(name, '{');
      await directory.get(name);
    }
    expect(onInvalid).toHaveBeenCalledTimes(3);
    // alpha was dropped to make room: it is reported again.
    await directory.get('alpha');
    expect(onInvalid).toHaveBeenCalledTimes(4);
    await directory.get('gamma');
    expect(onInvalid).toHaveBeenCalledTimes(4);
  });

  it('refuses to answer for a name that is not a tenant name', async () => {
    const { directory, state, onInvalid } = setup();
    state.tenants.set('Al/pha', record());
    await expect(directory.get('Al/pha')).resolves.toBeUndefined();
    expect(onInvalid).toHaveBeenCalledOnce();
  });

  it('throws when Valkey does not answer', async () => {
    const { directory, state } = setup();
    state.failure = new Error('Command timed out');
    await expect(directory.get('alpha')).rejects.toBeInstanceOf(TenantDirectoryUnavailableError);
    state.failure = null;
    state.commandFailure = new Error('NOPERM');
    await expect(directory.get('alpha')).rejects.toBeInstanceOf(TenantDirectoryUnavailableError);
  });

  it('throws once the heartbeat is too old, and serves again when it is back', async () => {
    const { directory, state, onStaleChange, advance } = setup();
    state.tenants.set('alpha', record());
    await expect(directory.get('alpha')).resolves.toBeDefined();

    advance(600_001);
    await expect(directory.get('alpha')).rejects.toThrow(/last heartbeat 600s ago/);
    await expect(directory.get('alpha')).rejects.toBeInstanceOf(TenantDirectoryUnavailableError);
    expect(onStaleChange).toHaveBeenCalledOnce();
    expect(onStaleChange).toHaveBeenLastCalledWith(true, 600_001);

    state.heartbeat = String(NOW + 600_001);
    await expect(directory.get('alpha')).resolves.toBeDefined();
    expect(onStaleChange).toHaveBeenLastCalledWith(false, 0);
  });

  it('treats a heartbeat from the future as stale, beyond a small skew', async () => {
    const { directory, state, onStaleChange } = setup();
    state.tenants.set('alpha', record());
    state.heartbeat = String(NOW + 60_000);
    await expect(directory.get('alpha')).resolves.toBeDefined();
    state.heartbeat = String(NOW + 60_001);
    await expect(directory.get('alpha')).rejects.toThrow(/in the future/);
    expect(onStaleChange).toHaveBeenLastCalledWith(true, -60_001);
    state.heartbeat = '1e300';
    await expect(directory.get('alpha')).rejects.toBeInstanceOf(TenantDirectoryUnavailableError);
    state.heartbeat = String(NOW);
    await expect(directory.get('alpha')).resolves.toBeDefined();
  });

  it('throws without a heartbeat', async () => {
    const { directory, state } = setup();
    state.tenants.set('alpha', record());
    state.heartbeat = null;
    await expect(directory.get('alpha')).rejects.toThrow(/no heartbeat/);
    state.heartbeat = 'soon';
    await expect(directory.get('alpha')).rejects.toThrow(/no heartbeat/);
  });

  it('starts only when the directory has been written', async () => {
    const { directory, state, client } = setup();
    await directory.start();
    expect(client.connect).toHaveBeenCalledOnce();

    const other = setup();
    other.state.heartbeat = null;
    await expect(other.directory.start()).rejects.toThrow(/\{directory\}:heartbeat/);
    expect(state.status).toBe('ready');
  });

  it('gives up starting when Valkey cannot be reached', async () => {
    const { directory, client } = setup();
    client.connect.mockImplementation(() => new Promise(() => {}));
    await expect(directory.start(20)).rejects.toThrow(/timed out/);
  });
});
