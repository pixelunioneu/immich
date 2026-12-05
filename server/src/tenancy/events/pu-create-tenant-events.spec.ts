import { clearEnvCache } from 'src/repositories/config.repository.js';
import { createTenantEvents, isSharedProcess } from 'src/tenancy/events/create-tenant-events.js';
import { SharedWorkerEvents } from 'src/tenancy/events/shared-worker-events.js';

const publish = vi.fn((_channel: string, _message: string) => Promise.resolve(1));
const quit = vi.fn(() => Promise.resolve('OK'));
const subscribe = vi.fn(() => Promise.resolve(1));

vi.mock('ioredis', () => {
  class Redis {
    status = 'ready';
    duplicate() {
      return new Redis();
    }
    on() {
      return this;
    }
    publish(channel: string, message: string) {
      return publish(channel, message);
    }
    subscribe(...args: unknown[]) {
      return (subscribe as any)(...args);
    }
    quit() {
      return quit();
    }
    disconnect() {}
  }
  return { Redis };
});

const KEYS = ['PU_SHARED_WORKER', 'PU_TENANT_NAME', 'IMMICH_WORKERS_EXCLUDE', 'PU_SHARED_API'] as const;

describe('createTenantEvents', () => {
  const saved: Record<string, string | undefined> = {};
  const deps = { logger: { warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, dispatch: vi.fn(() => Promise.resolve()) };

  beforeEach(() => {
    for (const key of KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    clearEnvCache();
    publish.mockClear();
    quit.mockClear();
  });

  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
    clearEnvCache();
  });

  it('is not shared, and builds nothing, without either flag', () => {
    expect(isSharedProcess()).toBe(false);
    expect(createTenantEvents(deps, [])).toBeNull();
  });

  it("builds a worker's events for its own tenant when PU_SHARED_WORKER is set", async () => {
    process.env.PU_SHARED_WORKER = 'true';
    process.env.PU_TENANT_NAME = 'alpha';
    process.env.IMMICH_WORKERS_EXCLUDE = 'api';
    clearEnvCache();

    expect(isSharedProcess()).toBe(true);
    const events = createTenantEvents(deps, ['HlsSessionRequest']);
    expect(events).toBeInstanceOf(SharedWorkerEvents);

    events!.clientBroadcast('on_user_delete', 'u');
    events!.serverSend('HlsSessionEnd', { sessionId: 's' });
    events!.serverSend('ConfigUpdate', { oldConfig: {}, newConfig: {} } as any);

    const sent = publish.mock.calls.map(([channel, raw]) => [channel, JSON.parse(raw)]);
    expect(sent.map(([channel]) => channel)).toEqual([
      'tenant:{alpha}:events:api',
      'tenant:{alpha}:events:api',
      'tenant:{alpha}:events:worker',
    ]);
    expect(sent.map(([, message]) => [message.kind, message.event])).toEqual([
      ['client', 'on_user_delete'],
      ['server', 'HlsSessionEnd'],
      ['server', 'ConfigUpdate'],
    ]);

    await events!.close();
    expect(quit).toHaveBeenCalledTimes(2);
  });
});
