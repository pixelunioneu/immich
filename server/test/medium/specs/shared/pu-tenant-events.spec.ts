import { Redis } from 'ioredis';
import { io, type Socket } from 'socket.io-client';
import { seedUser, startSharedApi, type SharedHarness } from 'test/medium/specs/shared/harness.js';

/**
PixelUnion: live events in a shared API.

Two tenants hold the same user id and the same API key, and each has a real socket.io client
connected. The only thing telling the sockets apart is the tenant of the handshake, so any
event that reaches the wrong socket is a leak. The hostile publisher plays a compromised
worker of one tenant, with raw access to the shared Valkey.
*/

const USER_ID = '11111111-1111-4111-8111-111111111111';
const EMAIL = 'same@example.com';
const API_KEY = 'the-same-api-key-in-both-tenants';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const valid = (overrides: Record<string, unknown> = {}) => ({
  v: 1,
  kind: 'client',
  event: 'on_asset_delete',
  room: USER_ID,
  data: ['marker'],
  ...overrides,
});

const waitFor = async (predicate: () => boolean) => {
  const end = Date.now() + 4000;
  while (Date.now() < end) {
    if (predicate()) {
      return true;
    }
    await sleep(25);
  }
  return predicate();
};

/** A channel name with an arbitrary tenant part, braces and all. */
const channelOf = (prefix: string, tenantPart: string, suffix = 'events:api') =>
  [prefix, ':{', tenantPart, '}:', suffix].join('');

type Received = { event: string; args: unknown[] };

interface Client {
  socket: Socket;
  received: Received[];
  /** The handshake went through: the server said hello and joined the rooms. */
  ready: boolean;
  /** `error` events the server sent. */
  errors: unknown[];
  disconnected: boolean;
}

const expectRefused = (client: Client) => {
  expect(client.ready).toBe(false);
  expect(client.errors).toEqual(['unauthorized']);
  expect(client.disconnected).toBe(true);
};

/** Every room any socket of the server is in. */
const socketRooms = (repository: any) => {
  const names = new Set<string>();
  for (const [, socket] of repository.server.sockets.sockets) {
    for (const room of socket.rooms) {
      names.add(room);
    }
  }
  return names;
};

describe('shared API: live events per tenant', () => {
  let harness: SharedHarness;
  let ws: any;
  let events: any;
  let registry: any;
  let runAsTenant: (tenant: any, fn: () => any) => any;
  let peekTenant: () => any;
  let tenantEventChannel: (prefix: string, tenant: string, to: 'api' | 'worker') => string;
  let keyPrefix: string;
  let hostile: Redis;
  const clients: Client[] = [];

  beforeAll(async () => {
    harness = await startSharedApi({ valkey: true });
    for (const name of ['alpha', 'beta']) {
      await seedUser(harness.tenants[name], { id: USER_ID, email: EMAIL, name: `user-of-${name}`, apiKey: API_KEY });
    }

    const { WebsocketRepository } = await import('src/repositories/websocket.repository.js');
    const { EventRepository } = await import('src/repositories/event.repository.js');
    const { TenantRegistry } = await import('src/tenancy/tenant-registry.js');
    const context = await import('src/tenancy/tenant-context.js');
    const settings = await import('src/tenancy/shared-settings.js');
    ws = harness.app.get(WebsocketRepository);
    events = harness.app.get(EventRepository);
    registry = harness.app.get(TenantRegistry);
    runAsTenant = context.runAsTenant;
    peekTenant = context.peekTenant;
    tenantEventChannel = settings.tenantEventChannel;
    keyPrefix = 'tenant';
    hostile = new Redis({ host: harness.valkey!.host, port: harness.valkey!.port });
  }, 120_000);

  afterAll(async () => {
    for (const { socket } of clients) {
      socket.close();
    }
    hostile?.disconnect();
    await harness?.close();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Connects to 127.0.0.1 while claiming `host` in the Host header. */
  const connect = async (host: string, extraHeaders: Record<string, string> = {}): Promise<Client> => {
    const socket = io(`http://127.0.0.1:${harness.port}`, {
      path: '/api/socket.io',
      transports: ['websocket'],
      reconnection: false,
      extraHeaders: { host, 'x-api-key': API_KEY, ...extraHeaders },
    });
    const client: Client = { socket, received: [], ready: false, errors: [], disconnected: false };
    clients.push(client);

    const { promise: settled, resolve: markReady } = Promise.withResolvers<void>();
    socket.on('error', (error: unknown) => {
      client.errors.push(error);
    });
    socket.on('disconnect', () => {
      client.disconnected = true;
      markReady();
    });
    socket.on('connect_error', () => {
      client.disconnected = true;
      markReady();
    });
    socket.onAny((event: string, ...args: unknown[]) => {
      // The hello after a successful handshake is sent once the rooms are joined.
      if (event === 'on_server_version' && !client.ready) {
        client.ready = true;
        markReady();
        return;
      }
      client.received.push({ event, args });
    });

    await Promise.race([settled, sleep(5000)]);
    return client;
  };

  const tenantOf = (name: string) => registry.resolve(name);

  const inTenant = async <T>(name: string, fn: () => T): Promise<T> => {
    const tenant = await tenantOf(name);
    return runAsTenant(tenant, fn);
  };

  const publish = (channel: string, message: unknown) =>
    hostile.publish(channel, typeof message === 'string' ? message : JSON.stringify(message));

  const apiChannel = (tenant: string) => tenantEventChannel(keyPrefix, tenant, 'api');
  const workerChannel = (tenant: string) => tenantEventChannel(keyPrefix, tenant, 'worker');

  const markersOf = (client: Client) => client.received.filter(({ event }) => event === 'on_asset_delete');

  describe('with an alpha socket and a beta socket for the same user and API key', () => {
    let alpha: Client;
    let beta: Client;

    beforeAll(async () => {
      alpha = await connect('alpha.shared.test');
      beta = await connect('beta.shared.test');
      expect(alpha.ready).toBe(true);
      expect(beta.ready).toBe(true);
    });

    beforeEach(() => {
      alpha.received.length = 0;
      beta.received.length = 0;
    });

    it('clientSend in alpha reaches only the alpha socket', async () => {
      await inTenant('alpha', () => ws.clientSend('on_asset_delete', USER_ID, 'for-alpha'));

      expect(await waitFor(() => markersOf(alpha).length > 0)).toBe(true);
      await sleep(300);
      expect(markersOf(alpha)).toEqual([{ event: 'on_asset_delete', args: ['for-alpha'] }]);
      expect(beta.received).toEqual([]);
    });

    it('clientSend in beta reaches only the beta socket', async () => {
      await inTenant('beta', () => ws.clientSend('on_asset_delete', USER_ID, 'for-beta'));

      expect(await waitFor(() => markersOf(beta).length > 0)).toBe(true);
      await sleep(300);
      expect(markersOf(beta)).toEqual([{ event: 'on_asset_delete', args: ['for-beta'] }]);
      expect(alpha.received).toEqual([]);
    });

    it('clientBroadcast in alpha reaches only alpha sockets', async () => {
      await inTenant('alpha', () => ws.clientBroadcast('on_user_delete', 'gone'));

      expect(await waitFor(() => alpha.received.length > 0)).toBe(true);
      await sleep(300);
      expect(alpha.received).toEqual([{ event: 'on_user_delete', args: ['gone'] }]);
      expect(beta.received).toEqual([]);
    });

    it('refuses clientSend and clientBroadcast without a tenant in context', () => {
      expect(() => ws.clientSend('on_asset_delete', USER_ID, 'x')).toThrow();
      expect(() => ws.clientBroadcast('on_user_delete', 'x')).toThrow();
    });

    it('does not deliver a room that is not a UUID, and does not throw', async () => {
      await inTenant('alpha', () => {
        ws.clientSend('on_asset_delete', 'private', 'x');
        ws.clientSend('on_asset_delete', `t:beta:${USER_ID}`, 'x');
      });
      await sleep(300);
      expect(alpha.received).toEqual([]);
      expect(beta.received).toEqual([]);
    });

    it('does not put any socket in a bare user id room', () => {
      // Whatever a client does, it never sits in a bare UUID room in shared mode.
      const rooms = socketRooms(ws);
      for (const room of rooms) {
        expect(room).not.toBe(USER_ID);
      }
    });

    it('puts each socket in tenant-prefixed rooms', () => {
      const rooms = socketRooms(ws);
      expect(rooms).toContain('t:alpha');
      expect(rooms).toContain(`t:alpha:${USER_ID}`);
      expect(rooms).toContain('t:beta');
      expect(rooms).toContain(`t:beta:${USER_ID}`);
    });

    describe('serverSend', () => {
      it('refuses every server event that is not an API to worker one, and without a tenant', async () => {
        await inTenant('alpha', () => {
          for (const event of ['ConfigUpdate', 'AppRestart', 'LibraryCreate', 'HlsSessionResult', 'HlsSegmentResult']) {
            expect(() => ws.serverSend(event, {})).toThrow();
          }
        });
        expect(() => ws.serverSend('HlsSessionEnd', { sessionId: 'x' })).toThrow();
      });

      it("publishes an API to worker event on the tenant's worker channel only", async () => {
        const seen: Record<string, string[]> = { alpha: [], beta: [] };
        const spy = new Redis({ host: harness.valkey!.host, port: harness.valkey!.port });
        spy.on('message', (channel, message) => {
          for (const [name, messages] of Object.entries(seen)) {
            if (channel === workerChannel(name)) {
              messages.push(message);
            }
          }
        });
        await spy.subscribe(workerChannel('alpha'), workerChannel('beta'));

        await inTenant('alpha', () => ws.serverSend('HlsSessionEnd', { sessionId: 'session-1' }));
        expect(await waitFor(() => seen.alpha.length > 0)).toBe(true);
        await sleep(200);
        spy.disconnect();

        expect(seen.beta).toEqual([]);
        expect(seen.alpha).toHaveLength(1);
        expect(JSON.parse(seen.alpha[0])).toMatchObject({
          v: 1,
          kind: 'server',
          event: 'HlsSessionEnd',
          data: [{ sessionId: 'session-1' }],
        });
      });
    });

    describe('a hostile publisher on the alpha channel', () => {
      it('never reaches beta, survives bad messages, and still delivers a valid one to alpha only', async () => {
        const dispatched = vi.spyOn(events, 'onEvent').mockResolvedValue(undefined);
        const channel = apiChannel('alpha');
        const oversized = valid({ data: ['x'.repeat(400_000)] });

        const attacks: unknown[] = [
          // names beta inside the message
          valid({ tenant: 'beta' }),
          valid({ room: `t:beta:${USER_ID}` }),
          valid({ room: 't:beta' }),
          valid({ room: `beta:${USER_ID}` }),
          valid({ room: 'not-a-uuid' }),
          valid({ room: '' }),
          valid({ origin: 5 }),
          // malformed or oversized
          oversized,
          'this is not json',
          '[]',
          'null',
          JSON.stringify({ v: 1 }),
          // wrong version and shape
          valid({ v: 2 }),
          valid({ v: '1' }),
          valid({ kind: 'other' }),
          valid({ data: 'marker' }),
          valid({ data: undefined }),
          // events no worker may relay
          valid({ event: 'AppRestartV1', data: [{ isMaintenanceMode: true }] }),
          valid({ event: 'on_server_version', data: [{}] }),
          valid({ event: 'not_an_event' }),
          valid({ event: '__proto__' }),
          // server events a worker may not send
          valid({ kind: 'server', event: 'ConfigUpdate', room: undefined, data: [{ newConfig: {}, oldConfig: {} }] }),
          valid({ kind: 'server', event: 'AppRestart', room: undefined, data: [{ isMaintenanceMode: true }] }),
          valid({ kind: 'server', event: 'LibraryCreate', room: undefined, data: [] }),
          valid({ kind: 'server', event: 'HlsSessionRequest', room: undefined, data: [{}] }),
          // a server event it may send, with arguments of the wrong shape
          valid({ kind: 'server', event: 'HlsSessionEnd', room: undefined, data: [{ sessionId: 5 }] }),
          valid({
            kind: 'server',
            event: 'HlsSessionEnd',
            room: undefined,
            data: [{ sessionId: 'a', tenant: 'beta' }],
          }),
          // a server event does not take a room
          valid({ kind: 'server', event: 'HlsSessionEnd', room: USER_ID, data: [{ sessionId: 'a' }] }),
        ];
        for (const attack of attacks) {
          await publish(channel, attack);
        }
        // the last one: valid, and for the user id both tenants have
        await publish(channel, valid({ data: ['the-valid-one'] }));

        expect(await waitFor(() => markersOf(alpha).length > 0)).toBe(true);
        await sleep(500);

        expect(beta.received).toEqual([]);
        expect(alpha.received).toEqual([{ event: 'on_asset_delete', args: ['the-valid-one'] }]);
        expect(dispatched).not.toHaveBeenCalled();

        // the process is still up and serving
        const { status } = await harness.request({
          host: 'alpha.shared.test',
          path: '/api/users/me',
          headers: { 'x-api-key': API_KEY },
        });
        expect(status).toBe(200);
      });

      it('delivers a message without a room to the tenant room of alpha only', async () => {
        await publish(apiChannel('alpha'), valid({ room: undefined, data: ['to-everyone-in-alpha'] }));

        expect(await waitFor(() => alpha.received.length > 0)).toBe(true);
        await sleep(300);
        expect(alpha.received).toEqual([{ event: 'on_asset_delete', args: ['to-everyone-in-alpha'] }]);
        expect(beta.received).toEqual([]);
      });

      it('runs an accepted worker server event in the tenant of the channel', async () => {
        const seenTenants: unknown[] = [];
        const dispatched = vi.spyOn(events, 'onEvent').mockImplementation((event: any) => {
          seenTenants.push({ name: event.name, args: event.args, server: event.server, tenant: peekTenant()?.name });
        });

        await publish(
          apiChannel('alpha'),
          valid({ kind: 'server', event: 'HlsSessionEnd', room: undefined, data: [{ sessionId: 's1' }] }),
        );
        await publish(
          apiChannel('beta'),
          valid({
            kind: 'server',
            event: 'HlsSessionResult',
            room: undefined,
            data: [{ sessionId: 's2', error: 'e' }],
          }),
        );
        expect(await waitFor(() => seenTenants.length === 2)).toBe(true);

        expect(dispatched).toHaveBeenCalledTimes(2);
        expect(seenTenants).toEqual([
          { name: 'HlsSessionEnd', args: [{ sessionId: 's1' }], server: true, tenant: 'alpha' },
          { name: 'HlsSessionResult', args: [{ sessionId: 's2', error: 'e' }], server: true, tenant: 'beta' },
        ]);
      });

      it('drops a server event for a tenant the registry refuses', async () => {
        const dispatched = vi.spyOn(events, 'onEvent').mockResolvedValue(undefined);
        // `nodb` does not exist here: a valid name, but nobody serves it.
        await publish(
          tenantEventChannel(keyPrefix, 'nobody', 'api'),
          valid({ kind: 'server', event: 'HlsSessionEnd', room: undefined, data: [{ sessionId: 's' }] }),
        );
        await publish(apiChannel('alpha'), valid({ data: ['control'] }));
        expect(await waitFor(() => alpha.received.length > 0)).toBe(true);
        await sleep(200);
        expect(dispatched).not.toHaveBeenCalled();
      });
    });

    describe('channel names that are not exactly one tenant', () => {
      it('delivers nothing', async () => {
        const good = apiChannel('alpha');
        const channels = [
          `${good}:extra`,
          `${good}x`,
          `x${good}`,
          channelOf('other', 'alpha'),
          channelOf(keyPrefix, 'al*pha'),
          channelOf(keyPrefix, 'al?pha'),
          channelOf(keyPrefix, '[a]lpha'),
          channelOf(keyPrefix, 'alpha}'),
          channelOf(keyPrefix, '{alpha'),
          channelOf(keyPrefix, 'alpha:beta'),
          channelOf(keyPrefix, 'alpha}:x:{beta'),
          channelOf(keyPrefix, ''),
          channelOf(keyPrefix, 'ALPHA'),
          channelOf(keyPrefix, '*'),
          channelOf(keyPrefix, 'alpha', 'events:worker'),
          channelOf(keyPrefix, 'alpha', 'events'),
        ];
        for (const channel of channels) {
          await publish(channel, valid({ data: [`via ${channel}`] }));
        }
        await publish(good, valid({ data: ['control'] }));

        expect(await waitFor(() => alpha.received.length > 0)).toBe(true);
        await sleep(500);
        expect(alpha.received).toEqual([{ event: 'on_asset_delete', args: ['control'] }]);
        expect(beta.received).toEqual([]);
      });
    });

    describe('origin', () => {
      it('delivers a message from another origin, once', async () => {
        await publish(apiChannel('alpha'), valid({ origin: 'some-other-replica', data: ['from-elsewhere'] }));

        expect(await waitFor(() => alpha.received.length > 0)).toBe(true);
        await sleep(300);
        expect(alpha.received).toEqual([{ event: 'on_asset_delete', args: ['from-elsewhere'] }]);
        expect(beta.received).toEqual([]);
      });

      it('does not deliver its own message twice, and publishes it for the other replicas', async () => {
        const seen: any[] = [];
        const spy = new Redis({ host: harness.valkey!.host, port: harness.valkey!.port });
        spy.on('message', (_channel, message) => {
          seen.push(JSON.parse(message));
        });
        await spy.subscribe(apiChannel('alpha'));

        await inTenant('alpha', () => ws.clientSend('on_asset_delete', USER_ID, 'mine'));
        expect(await waitFor(() => seen.length > 0)).toBe(true);
        await sleep(400);

        expect(markersOf(alpha)).toEqual([{ event: 'on_asset_delete', args: ['mine'] }]);
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({
          v: 1,
          kind: 'client',
          event: 'on_asset_delete',
          room: USER_ID,
          data: ['mine'],
        });
        expect(typeof seen[0].origin).toBe('string');
        expect(seen[0]).not.toHaveProperty('tenant');

        // Replayed by someone else with the same origin: this replica ignores it.
        alpha.received.length = 0;
        await publish(apiChannel('alpha'), { ...seen[0], data: ['replay'] });
        await publish(apiChannel('alpha'), valid({ origin: 'another', data: ['control'] }));
        expect(await waitFor(() => alpha.received.length > 0)).toBe(true);
        await sleep(300);
        expect(alpha.received).toEqual([{ event: 'on_asset_delete', args: ['control'] }]);
        spy.disconnect();
      });
    });
  });

  describe('handshake', () => {
    it.each([
      ['an unknown tenant', 'nobody.shared.test'],
      ['a host outside the base domain', 'alpha.other.test'],
      ['the base domain itself', 'shared.test'],
      ['a host that only ends like the base domain', 'alpha.shared.test.example.com'],
      ['two labels in front of the base domain', 'x.alpha.shared.test'],
      ['an IP address', '127.0.0.1'],
    ])('refuses %s the same way as a bad login', async (_name, host) => {
      expectRefused(await connect(host));
    });

    it('refuses a known tenant with a wrong API key', async () => {
      expectRefused(await connect('alpha.shared.test', { 'x-api-key': 'wrong' }));
    });

    it('takes the tenant from Host and ignores X-Forwarded-Host', async () => {
      const alpha = await connect('alpha.shared.test', {
        'x-forwarded-host': 'beta.shared.test',
        forwarded: 'host=beta.shared.test',
        'x-original-host': 'beta.shared.test',
      });
      const beta = await connect('beta.shared.test');
      expect(alpha.ready).toBe(true);
      expect(beta.ready).toBe(true);
      alpha.received.length = 0;
      beta.received.length = 0;

      await inTenant('alpha', () => ws.clientBroadcast('on_user_delete', 'for-alpha-only'));
      expect(await waitFor(() => alpha.received.length > 0)).toBe(true);
      await sleep(300);
      expect(beta.received).toEqual([]);

      await inTenant('beta', () => ws.clientBroadcast('on_user_delete', 'for-beta-only'));
      expect(await waitFor(() => beta.received.length > 0)).toBe(true);
      await sleep(300);
      expect(alpha.received.map(({ args }) => args[0])).toEqual(['for-alpha-only']);
      expect(beta.received.map(({ args }) => args[0])).toEqual(['for-beta-only']);
    });
  });
});
