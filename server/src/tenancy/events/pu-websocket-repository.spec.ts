import { clearEnvCache } from 'src/repositories/config.repository.js';
import { WebsocketRepository, serverEvents } from 'src/repositories/websocket.repository.js';

const created = vi.hoisted(() => ({ clients: 0 }));
const publish = vi.fn((_channel: string, _message: string) => Promise.resolve(1));

vi.mock('ioredis', () => {
  class Redis {
    status = 'ready';
    constructor() {
      created.clients++;
    }
    duplicate() {
      return new Redis();
    }
    on() {
      return this;
    }
    publish(channel: string, message: string) {
      return publish(channel, message);
    }
    subscribe() {
      return Promise.resolve(1);
    }
    psubscribe() {
      return Promise.resolve(1);
    }
    quit() {
      return Promise.resolve('OK');
    }
    disconnect() {}
  }
  return { Redis };
});

const KEYS = ['PU_SHARED_API', 'PU_SHARED_WORKER', 'PU_TENANT_NAME', 'IMMICH_WORKERS_EXCLUDE'] as const;
const ID = '11111111-1111-4111-8111-111111111111';

const setup = () => {
  const emit = vi.fn();
  const server = {
    on: vi.fn(),
    emit: vi.fn(),
    serverSideEmit: vi.fn(),
    to: vi.fn(() => ({ emit })),
  };
  const logger = { setContext: vi.fn(), log: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const eventRepository = { onEvent: vi.fn(() => Promise.resolve()), emit: vi.fn(() => Promise.resolve()) };
  const repository = new WebsocketRepository(eventRepository as any, logger as any);
  (repository as any).server = server;
  const authFn = vi.fn();
  repository.setAuthFn(authFn);
  const client = { id: 'c1', emit: vi.fn(), disconnect: vi.fn(), join: vi.fn(), handshake: { headers: {} } };
  return { repository, server, emit, eventRepository, authFn, client };
};

describe('WebsocketRepository and the shared mode flags', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    clearEnvCache();
    created.clients = 0;
    publish.mockClear();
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

  describe('with neither flag', () => {
    it('listens for every server event, and sends as it always has', () => {
      const { repository, server, emit, eventRepository } = setup();
      repository.afterInit(server as any);

      expect(server.on.mock.calls.map(([event]) => event)).toEqual([...serverEvents]);
      server.on.mock.calls[0][1]({ x: 1 });
      expect(eventRepository.onEvent).toHaveBeenCalledWith({ name: 'ConfigUpdate', args: [{ x: 1 }], server: true });

      repository.clientSend('on_asset_delete', ID, 'a');
      expect(server.to).toHaveBeenCalledWith(ID);
      expect(emit).toHaveBeenCalledWith('on_asset_delete', 'a');

      repository.clientBroadcast('on_user_delete', 'u');
      expect(server.emit).toHaveBeenCalledWith('on_user_delete', 'u');

      repository.serverSend('HlsSessionEnd', { sessionId: 's' });
      expect(server.serverSideEmit).toHaveBeenCalledWith('HlsSessionEnd', { sessionId: 's' });

      expect(created.clients).toBe(0);
      expect(publish).not.toHaveBeenCalled();
    });

    it('authenticates a connection and joins the bare id room', async () => {
      const { repository, client, authFn, eventRepository } = setup();
      authFn.mockResolvedValue({ user: { id: ID }, session: { id: 'session' } });
      await repository.handleConnection(client as any);
      expect(client.join).toHaveBeenCalledWith(ID);
      expect(client.join).toHaveBeenCalledWith('session');
      expect(eventRepository.emit).toHaveBeenCalledWith('WebsocketConnect', { userId: ID });
      expect(client.emit).not.toHaveBeenCalled();
    });
  });

  describe("as a tenant's worker next to a shared API", () => {
    beforeEach(() => {
      process.env.PU_SHARED_WORKER = 'true';
      process.env.PU_TENANT_NAME = 'alpha';
      process.env.IMMICH_WORKERS_EXCLUDE = 'api';
      clearEnvCache();
    });

    it('registers no server event handlers on the socket server, and sends through the channels', () => {
      const { repository, server, emit } = setup();
      repository.afterInit(server as any);

      expect(server.on).not.toHaveBeenCalled();

      repository.clientBroadcast('on_user_delete', 'u');
      repository.clientSend('on_asset_delete', ID, 'a');
      repository.serverSend('HlsSessionResult', { sessionId: 's' });
      repository.serverSend('ConfigUpdate', { oldConfig: {}, newConfig: {} } as any);

      expect(publish.mock.calls.map(([channel]) => channel)).toEqual([
        'tenant:{alpha}:events:api',
        'tenant:{alpha}:events:api',
        'tenant:{alpha}:events:api',
        'tenant:{alpha}:events:worker',
      ]);
      expect(server.to).not.toHaveBeenCalled();
      expect(server.emit).not.toHaveBeenCalled();
      expect(server.serverSideEmit).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('refuses a socket connection: a worker has no clients', async () => {
      const { repository, server, client, authFn } = setup();
      repository.afterInit(server as any);
      await repository.handleConnection(client as any);
      expect(authFn).not.toHaveBeenCalled();
      expect(client.emit).toHaveBeenCalledWith('error', 'unauthorized');
      expect(client.disconnect).toHaveBeenCalled();
    });
  });

  describe('in a shared process that has not started its events', () => {
    it.each(['PU_SHARED_API', 'PU_SHARED_WORKER'] as const)('refuses to send, with %s set', (flag) => {
      process.env[flag] = 'true';
      const { repository, server, emit } = setup();

      expect(() => repository.clientSend('on_asset_delete', ID, 'a')).toThrow(/not running/);
      expect(() => repository.clientBroadcast('on_user_delete', 'u')).toThrow(/not running/);
      expect(() => repository.serverSend('HlsSessionEnd', { sessionId: 's' })).toThrow(/not running/);
      expect(server.to).not.toHaveBeenCalled();
      expect(server.emit).not.toHaveBeenCalled();
      expect(server.serverSideEmit).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    });

    it('closes the connection of a socket with the answer of a bad login', async () => {
      process.env.PU_SHARED_API = 'true';
      const { repository, client, authFn } = setup();
      await repository.handleConnection(client as any);
      expect(authFn).not.toHaveBeenCalled();
      expect(client.emit).toHaveBeenCalledWith('error', 'unauthorized');
      expect(client.disconnect).toHaveBeenCalled();
    });
  });
});
