import { SharedWorkerEvents } from 'src/tenancy/events/shared-worker-events.js';

const ID = '11111111-1111-4111-8111-111111111111';
const noop = () => {};
const SERVER_EVENTS = [
  'ConfigUpdate',
  'AppRestart',
  'LibraryCreate',
  'LibraryUpdate',
  'LibraryDelete',
  'HlsSessionRequest',
  'HlsSessionEnd',
];

const setup = () => {
  let handler: (channel: string, raw: string) => void = noop;
  const bus = {
    instanceId: 'me',
    publish: vi.fn(),
    subscribe: vi.fn((_channel: string, fn: typeof handler) => {
      handler = fn;
      return Promise.resolve();
    }),
    close: vi.fn(() => Promise.resolve()),
  };
  const logger = { warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const dispatch = vi.fn((_name: string, _args: unknown[]) => Promise.resolve());
  const events = new SharedWorkerEvents(bus as any, 'tenant', 'alpha', SERVER_EVENTS, { logger, dispatch });
  void events.start();
  const receive = (message: unknown) =>
    handler('tenant:{alpha}:events:worker', typeof message === 'string' ? message : JSON.stringify(message));
  return { events, bus, logger, dispatch, receive };
};

const message = (overrides: Record<string, unknown> = {}) => ({
  v: 1,
  kind: 'server',
  event: 'HlsSessionRequest',
  data: [{ sessionId: 's' }],
  ...overrides,
});

describe('SharedWorkerEvents', () => {
  it('listens on the own worker channel only', async () => {
    const { events, bus } = setup();
    await events.start();
    expect(bus.subscribe).toHaveBeenCalledWith('tenant:{alpha}:events:worker', expect.any(Function));
  });

  it('publishes client events on the own api channel, with no tenant inside', () => {
    const { events, bus } = setup();
    events.clientSend('on_upload_success', ID, { id: 'a' } as any);
    events.clientBroadcast('on_user_delete', 'u');
    expect(bus.publish).toHaveBeenNthCalledWith(1, 'tenant:{alpha}:events:api', {
      kind: 'client',
      event: 'on_upload_success',
      room: ID,
      data: [{ id: 'a' }],
    });
    expect(bus.publish).toHaveBeenNthCalledWith(2, 'tenant:{alpha}:events:api', {
      kind: 'client',
      event: 'on_user_delete',
      room: undefined,
      data: ['u'],
    });
  });

  it('does not publish a client event that does not leave a worker, or a room that is not an id', () => {
    const { events, bus } = setup();
    events.clientBroadcast('AppRestartV1', { isMaintenanceMode: true });
    events.clientSend('on_server_version', ID, {} as any);
    events.clientSend('on_asset_delete', 'private', 'x');
    expect(bus.publish).not.toHaveBeenCalled();
  });

  it('sends the answers to HLS requests to the api channel', () => {
    const { events, bus } = setup();
    for (const event of ['HlsSessionResult', 'HlsSegmentResult', 'HlsSessionEnd'] as const) {
      events.serverSend(event, { sessionId: 's' });
      expect(bus.publish).toHaveBeenLastCalledWith('tenant:{alpha}:events:api', {
        kind: 'server',
        event,
        data: [{ sessionId: 's' }],
      });
    }
  });

  it.each(['ConfigUpdate', 'AppRestart', 'LibraryCreate', 'HlsSessionRequest'] as const)(
    'does not send %s anywhere: only HLS results leave a worker',
    (event) => {
      const { events, bus } = setup();
      events.serverSend(event, {} as any);
      expect(bus.publish).not.toHaveBeenCalled();
    },
  );

  it.each(['ConfigUpdate', 'AppRestart', 'LibraryCreate', 'LibraryUpdate', 'LibraryDelete'])(
    'does not run %s on the word of its channel, even though the process has a handler for it',
    (event) => {
      const { receive, dispatch } = setup();
      receive(message({ event, data: [{}] }));
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it('dispatches a server event it knows', () => {
    const { receive, dispatch } = setup();
    receive(message());
    expect(dispatch).toHaveBeenCalledWith('HlsSessionRequest', [{ sessionId: 's' }]);
  });

  it('sends a handler that fails, or throws, through the drop limiter and not the error log', async () => {
    const { receive, dispatch, logger } = setup();
    for (let i = 0; i < 30; i++) {
      dispatch.mockImplementationOnce(
        i % 2
          ? () => Promise.reject(new Error('boom'))
          : () => {
              throw new Error('sync boom');
            },
      );
      receive(message());
    }
    await new Promise((resolve) => setImmediate(resolve));
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.warn.mock.calls.length).toBeLessThanOrEqual(10);
  });

  it('drops what it should not dispatch', () => {
    const { receive, dispatch } = setup();
    receive(message({ origin: 'me' }));
    receive(message({ kind: 'client' }));
    receive(message({ event: 'on_asset_delete' }));
    receive(message({ event: 'toString' }));
    receive(message({ room: ID }));
    receive(message({ tenant: 'beta' }));
    receive('nope');
    expect(dispatch).not.toHaveBeenCalled();
  });
});
