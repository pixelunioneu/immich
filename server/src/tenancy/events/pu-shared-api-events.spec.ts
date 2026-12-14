import { SharedApiEvents } from 'src/tenancy/events/shared-api-events.js';
import { runAsTenant } from 'src/tenancy/tenant-context.js';
import type { Tenant } from 'src/tenancy/tenant.js';

const ID = '11111111-1111-4111-8111-111111111111';
const tenant = (name: string) => ({ name }) as Tenant;
const noop = () => {};
const serverMessage = (event: string, data: unknown[], room?: string) => message({ kind: 'server', event, room, data });

const setup = () => {
  let handler: (channel: string, raw: string) => void = noop;
  const bus = {
    instanceId: 'me',
    publish: vi.fn(),
    psubscribe: vi.fn((_pattern: string, fn: typeof handler) => {
      handler = fn;
      return Promise.resolve();
    }),
    close: vi.fn(() => Promise.resolve()),
  };
  const emitted: { room: string; event: string; args: unknown[] }[] = [];
  const rooms = new Map<string, Set<string>>();
  const disconnected: string[] = [];
  const server = {
    sockets: { adapter: { rooms } },
    in: (room: string) => ({
      disconnectSockets: (close?: boolean) => {
        if (close) {
          disconnected.push(room);
        }
      },
    }),
    to: (room: string) => ({
      emit: (event: string, ...args: unknown[]) => {
        emitted.push({ room, event, args });
      },
    }),
  };
  const logger = { warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const dispatch = vi.fn((_name: string, _args: unknown[]) => Promise.resolve());
  const resolve = vi.fn((name: string) =>
    name === 'nodb' ? Promise.reject(new Error('refused')) : Promise.resolve(tenant(name)),
  );
  const refusedListeners = new Set<(name: string, reason: string) => void>();
  const registry = {
    resolve,
    onRefused: (listener: (name: string, reason: string) => void) => {
      refusedListeners.add(listener);
      return () => refusedListeners.delete(listener);
    },
  };
  const events = new SharedApiEvents(bus as any, 'tenant', {
    logger,
    dispatch,
    server: () => server as any,
    registry,
    socketCheckIntervalMs: 1000,
  });
  void events.start();
  return {
    events,
    bus,
    emitted,
    logger,
    dispatch,
    resolve,
    rooms,
    disconnected,
    refuse: (name: string, reason = 'other_cell') => {
      for (const listener of refusedListeners) {
        listener(name, reason);
      }
    },
    receive: (channel: string, message: unknown) =>
      handler(channel, typeof message === 'string' ? message : JSON.stringify(message)),
  };
};

const message = (overrides: Record<string, unknown> = {}) => ({
  v: 1,
  kind: 'client',
  event: 'on_asset_delete',
  room: ID,
  data: ['x'],
  ...overrides,
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('SharedApiEvents', () => {
  it('subscribes to the pattern of every tenant api channel', async () => {
    const { events, bus } = setup();
    await events.start();
    expect(bus.psubscribe).toHaveBeenCalledWith('tenant:{*}:events:api', expect.any(Function));
  });

  describe('sending', () => {
    it('sends to the rooms of the tenant in context, and publishes on its api channel', () => {
      const { events, bus, emitted } = setup();
      runAsTenant(tenant('alpha'), () => events.clientSend('on_asset_delete', ID, 'x'));
      expect(emitted).toEqual([{ room: `t:alpha:${ID}`, event: 'on_asset_delete', args: ['x'] }]);
      expect(bus.publish).toHaveBeenCalledWith('tenant:{alpha}:events:api', {
        kind: 'client',
        event: 'on_asset_delete',
        room: ID,
        data: ['x'],
      });
    });

    it('broadcasts to the tenant room only', () => {
      const { events, bus, emitted } = setup();
      runAsTenant(tenant('beta'), () => events.clientBroadcast('on_user_delete', 'u'));
      expect(emitted).toEqual([{ room: 't:beta', event: 'on_user_delete', args: ['u'] }]);
      expect(bus.publish).toHaveBeenCalledWith('tenant:{beta}:events:api', expect.objectContaining({ kind: 'client' }));
    });

    it('throws without a tenant, and sends nothing', () => {
      const { events, bus, emitted } = setup();
      expect(() => events.clientSend('on_asset_delete', ID, 'x')).toThrow(/No tenant in context/);
      expect(() => events.clientBroadcast('on_user_delete', 'x')).toThrow(/No tenant in context/);
      expect(() => events.serverSend('HlsSessionEnd', { sessionId: 'a' })).toThrow(/No tenant in context/);
      expect(emitted).toEqual([]);
      expect(bus.publish).not.toHaveBeenCalled();
    });

    it('keeps a local-only event off the bus, and drops a refused one', () => {
      const { events, bus, emitted, logger } = setup();
      runAsTenant(tenant('alpha'), () => {
        events.clientSend('on_server_version', ID, {} as any);
        events.clientBroadcast('AppRestartV1', { isMaintenanceMode: true });
      });
      expect(emitted).toEqual([{ room: `t:alpha:${ID}`, event: 'on_server_version', args: [{}] }]);
      expect(bus.publish).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('AppRestartV1'));
    });

    it('drops a room that is not an id, instead of building a room from it', () => {
      const { events, bus, emitted } = setup();
      runAsTenant(tenant('alpha'), () => {
        events.clientSend('on_asset_delete', 'private', 'x');
        events.clientSend('on_asset_delete', `t:beta:${ID}`, 'x');
      });
      expect(emitted).toEqual([]);
      expect(bus.publish).not.toHaveBeenCalled();
    });

    it('lets an API request event go to the worker of the tenant in context', () => {
      const { events, bus } = setup();
      for (const event of ['HlsSessionRequest', 'HlsHeartbeat', 'HlsSegmentRequest', 'HlsSessionEnd'] as const) {
        runAsTenant(tenant('alpha'), () => events.serverSend(event, { sessionId: 's' }));
        expect(bus.publish).toHaveBeenLastCalledWith('tenant:{alpha}:events:worker', {
          kind: 'server',
          event,
          data: [{ sessionId: 's' }],
        });
      }
    });

    it('refuses every other server event, even with a tenant', () => {
      const { events, bus } = setup();
      for (const event of [
        'ConfigUpdate',
        'AppRestart',
        'LibraryCreate',
        'LibraryUpdate',
        'LibraryDelete',
        'HlsSessionResult',
        'HlsSegmentResult',
      ] as const) {
        expect(() => runAsTenant(tenant('alpha'), () => events.serverSend(event))).toThrow(
          /not allowed on a shared API/,
        );
      }
      expect(bus.publish).not.toHaveBeenCalled();
    });
  });

  describe('receiving', () => {
    it('delivers a client message to the user room of the tenant of the channel', () => {
      const { receive, emitted } = setup();
      receive('tenant:{alpha}:events:api', message());
      expect(emitted).toEqual([{ room: `t:alpha:${ID}`, event: 'on_asset_delete', args: ['x'] }]);
    });

    it('delivers a client message without a room to the tenant room', () => {
      const { receive, emitted } = setup();
      receive('tenant:{beta}:events:api', message({ room: undefined }));
      expect(emitted).toEqual([{ room: 't:beta', event: 'on_asset_delete', args: ['x'] }]);
    });

    it('ignores a tenant named inside the message', () => {
      const { receive, emitted } = setup();
      receive('tenant:{alpha}:events:api', message({ tenant: 'beta' }));
      receive('tenant:{alpha}:events:api', message({ room: `t:beta:${ID}` }));
      expect(emitted).toEqual([]);
    });

    it('drops a message from a channel that is not exactly one tenant', () => {
      const { receive, emitted } = setup();
      for (const channel of [
        'tenant:{alpha}:events:worker',
        'tenant:{alpha}x}:events:api',
        'tenant:{*}:events:api',
        'tenant:{}:events:api',
        'other:{alpha}:events:api',
        'tenant:{alpha}:events:api:more',
      ]) {
        receive(channel, message());
      }
      expect(emitted).toEqual([]);
    });

    it('drops invalid, oversized and unparseable messages without throwing', () => {
      const { receive, emitted, logger } = setup();
      for (const raw of [
        'nope',
        '[]',
        JSON.stringify(message({ v: 2 })),
        JSON.stringify(message({ data: ['x'.repeat(300_000)] })),
      ]) {
        expect(() => receive('tenant:{alpha}:events:api', raw)).not.toThrow();
      }
      expect(emitted).toEqual([]);
      expect(logger.warn).toHaveBeenCalled();
    });

    it('drops events that are not relayed', () => {
      const { receive, emitted } = setup();
      for (const event of ['AppRestartV1', 'on_server_version', 'nope', '__proto__', 'ConfigUpdate']) {
        receive('tenant:{alpha}:events:api', message({ event }));
      }
      expect(emitted).toEqual([]);
    });

    it('skips its own origin and delivers another', () => {
      const { receive, emitted } = setup();
      receive('tenant:{alpha}:events:api', message({ origin: 'me' }));
      expect(emitted).toEqual([]);
      receive('tenant:{alpha}:events:api', message({ origin: 'someone-else' }));
      expect(emitted).toHaveLength(1);
    });

    it('does not publish what it received', () => {
      const { receive, bus } = setup();
      receive('tenant:{alpha}:events:api', message());
      expect(bus.publish).not.toHaveBeenCalled();
    });

    it('runs an accepted server event in the tenant of the channel', async () => {
      const { receive, dispatch, resolve } = setup();
      const seen: string[] = [];
      dispatch.mockImplementation(async () => {
        const { currentTenant } = await import('src/tenancy/tenant-context.js');
        seen.push(currentTenant().name);
      });
      receive(
        'tenant:{alpha}:events:api',
        message({ kind: 'server', event: 'HlsSessionEnd', room: undefined, data: [{ sessionId: 's' }] }),
      );
      await tick();
      expect(resolve).toHaveBeenCalledWith('alpha');
      expect(dispatch).toHaveBeenCalledWith('HlsSessionEnd', [{ sessionId: 's' }]);
      expect(seen).toEqual(['alpha']);
    });

    it('drops every server event but the three it accepts, and bad arguments, and a room', async () => {
      const { receive, dispatch } = setup();
      for (const raw of [
        serverMessage('ConfigUpdate', [{}]),
        serverMessage('AppRestart', [{ isMaintenanceMode: true }]),
        serverMessage('LibraryCreate', []),
        serverMessage('HlsSessionRequest', [{ sessionId: 's', assetId: 'a', ownerId: 'o' }]),
        serverMessage('HlsHeartbeat', [{ sessionId: 's' }]),
        serverMessage('HlsSessionEnd', [{ sessionId: 5 }]),
        serverMessage('HlsSessionEnd', [{ sessionId: 's', tenant: 'beta' }]),
        serverMessage('HlsSessionEnd', [{ sessionId: 's' }], ID),
        serverMessage('toString', []),
      ]) {
        receive('tenant:{alpha}:events:api', raw);
      }
      await tick();
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('drops a server event for a tenant the registry refuses', async () => {
      const { receive, dispatch } = setup();
      receive(
        'tenant:{nodb}:events:api',
        message({ kind: 'server', event: 'HlsSessionEnd', room: undefined, data: [{ sessionId: 's' }] }),
      );
      await tick();
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('sends a client event that makes the socket throw through the drop limiter, not the error log', () => {
      const { receive, logger, events } = setup();
      (events as any).deps.server = () => ({
        to: () => ({
          emit: () => {
            throw new RangeError('Maximum call stack size exceeded');
          },
        }),
      });
      for (let i = 0; i < 50; i++) {
        expect(() => receive('tenant:{alpha}:events:api', message())).not.toThrow();
      }
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn.mock.calls.length).toBeLessThanOrEqual(10);
      expect(logger.warn.mock.calls[0][0]).toContain('alpha');
    });

    it('drops a very deeply nested message as invalid_message', () => {
      const { receive, emitted, logger } = setup();
      const deep = `{"v":1,"kind":"client","event":"on_asset_delete","data":[${'['.repeat(5000)}${']'.repeat(5000)}]}`;
      receive('tenant:{alpha}:events:api', deep);
      expect(emitted).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('invalid_message'));
    });

    it('survives a handler that fails', async () => {
      const { receive, dispatch } = setup();
      dispatch.mockRejectedValue(new Error('boom'));
      expect(() =>
        receive(
          'tenant:{alpha}:events:api',
          message({ kind: 'server', event: 'HlsSessionEnd', room: undefined, data: [{ sessionId: 's' }] }),
        ),
      ).not.toThrow();
      await tick();
    });
  });

  describe('sockets of a tenant that is no longer served', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('closes the sockets of a tenant the registry refuses, and only that tenant', () => {
      const { events, refuse, disconnected } = setup();
      refuse('alpha');
      expect(disconnected).toEqual(['t:alpha']);
    });

    it('checks every tenant with an open socket again every interval, and closes what the registry refuses', async () => {
      vi.useFakeTimers();
      const { events, rooms, resolve, refuse, disconnected } = setup();
      resolve.mockImplementation((name: string) => {
        if (name === 'beta') {
          refuse('beta', 'other_cell');
          return Promise.reject(new Error('refused'));
        }
        return Promise.resolve(tenant(name));
      });
      // rooms of two tenants with sockets, one user room, and a bare id that is nobody's tenant
      for (const room of ['t:alpha', 't:alpha:' + ID, 't:beta', ID, 'x']) {
        rooms.set(room, new Set(['s1']));
      }
      await vi.advanceTimersByTimeAsync(1000);
      expect(resolve.mock.calls.map(([name]) => name).sort()).toEqual(['alpha', 'beta']);
      expect(disconnected).toEqual(['t:beta']);
      await events.close();
      resolve.mockClear();
      await vi.advanceTimersByTimeAsync(5000);
      expect(resolve).not.toHaveBeenCalled();
    });

    it('stops listening to the registry once closed', async () => {
      const { events, refuse, disconnected } = setup();
      await events.close();
      refuse('alpha');
      expect(disconnected).toEqual([]);
    });
  });
});
