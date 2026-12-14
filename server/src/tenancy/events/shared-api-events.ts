import type { ClientEventMap, ServerEvents } from 'src/repositories/websocket.repository.js';
import { clientEventAction } from 'src/tenancy/events/client-events.js';
import { DropLog, type TenantEventBus } from 'src/tenancy/events/event-bus.js';
import { isRoomId, parseEventMessage, type TenantEventMessage } from 'src/tenancy/events/event-message.js';
import { tenantOfRoom, tenantRoom, tenantUserRoom } from 'src/tenancy/events/rooms.js';
import { API_TO_WORKER_EVENTS, WORKER_TO_API_EVENTS, isWorkerToApiEvent } from 'src/tenancy/events/server-events.js';
import type { SharedApiEventsDeps, TenantEvents } from 'src/tenancy/events/tenant-events.js';
import { apiEventChannelPattern, tenantEventChannel, tenantFromEventChannel } from 'src/tenancy/shared-settings.js';
import { currentTenant, runAsTenant } from 'src/tenancy/tenant-context.js';

/**
PixelUnion: live events of a shared API process.

Sending: the tenant is the one in the running context, never an argument. A client event goes
to that tenant's rooms only, and is published on the tenant's `api` channel for the other
replicas. A server event is only ever an HLS request, published on the tenant's `worker`
channel; any other one is an error, because a shared API does not reconfigure or restart for
one tenant.

Receiving: the tenant is the one named by the channel and nothing in the message is believed
about tenants. Messages are checked, filtered through the allowlists, and delivered to that
tenant alone. A bad message is dropped and logged. It never throws out of here.
*/

/** A socket must not outlive its tenant's eligibility by much more than this. */
const DEFAULT_SOCKET_CHECK_INTERVAL_MS = 5000;
/** Tenants checked at the same time, so that a sweep over many tenants does not flood the directory. */
const SWEEP_CONCURRENCY = 16;

export class SharedApiEvents implements TenantEvents {
  private drops: DropLog;
  private stopListening?: () => void;
  private sweeper?: NodeJS.Timeout;
  private sweeping = false;

  constructor(
    private bus: TenantEventBus,
    private keyPrefix: string,
    private deps: SharedApiEventsDeps,
  ) {
    this.drops = new DropLog((line) => this.deps.logger.warn(line));
  }

  async start() {
    // A socket stays open after its handshake, so a tenant that moves away, is suspended or is
    // removed has to be sought out: the registry says so when a request notices, and a sweep
    // makes it notice for tenants that have a socket and no requests. Every replica sweeps for
    // its own sockets against the same directory, so no message between replicas is needed.
    this.stopListening = this.deps.registry.onRefused((tenant) => this.disconnectTenant(tenant));
    this.sweeper = setInterval(
      () => void this.sweep(),
      this.deps.socketCheckIntervalMs ?? DEFAULT_SOCKET_CHECK_INTERVAL_MS,
    );
    this.sweeper.unref();
    await this.bus.psubscribe(apiEventChannelPattern(this.keyPrefix), (channel, raw) => this.receive(channel, raw));
  }

  clientSend<T extends keyof ClientEventMap>(event: T, room: string, ...data: ClientEventMap[T]) {
    const tenant = currentTenant('a client event');
    if (!isRoomId(room)) {
      this.deps.logger.warn(`Not sending ${event} to tenant ${tenant.name}: the room is not an id`);
      return;
    }
    this.send(tenant.name, event, room, data);
  }

  clientBroadcast<T extends keyof ClientEventMap>(event: T, ...data: ClientEventMap[T]) {
    const tenant = currentTenant('a client event');
    this.send(tenant.name, event, undefined, data);
  }

  serverSend(event: ServerEvents, ...args: unknown[]) {
    if (!API_TO_WORKER_EVENTS.has(event)) {
      throw new Error(`Server event ${event} is not allowed on a shared API`);
    }
    const tenant = currentTenant('a server event');
    this.bus.publish(tenantEventChannel(this.keyPrefix, tenant.name, 'worker'), {
      kind: 'server',
      event,
      data: args,
    });
  }

  async close() {
    clearInterval(this.sweeper);
    this.sweeper = undefined;
    this.stopListening?.();
    this.stopListening = undefined;
    await this.bus.close();
  }

  private disconnectTenant(tenant: string) {
    this.deps.server()?.in(tenantRoom(tenant)).disconnectSockets(true);
  }

  /** Asks the registry about every tenant with an open socket; a refusal comes back through `onRefused`. */
  private async sweep() {
    const rooms = this.deps.server()?.sockets.adapter.rooms;
    if (!rooms || this.sweeping) {
      return;
    }
    this.sweeping = true;
    try {
      const tenants = rooms
        .keys()
        .map((room) => tenantOfRoom(room))
        .filter((name) => name !== undefined)
        .toArray();
      for (let i = 0; i < tenants.length; i += SWEEP_CONCURRENCY) {
        await Promise.allSettled(
          tenants.slice(i, i + SWEEP_CONCURRENCY).map((name) => this.deps.registry.resolve(name)),
        );
      }
    } finally {
      this.sweeping = false;
    }
  }

  private send(tenant: string, event: string, room: string | undefined, data: unknown[]) {
    const action = clientEventAction(event);
    if (action !== 'relay' && action !== 'local') {
      this.deps.logger.warn(`Not sending client event ${event} to tenant ${tenant}: it is refused on a shared API`);
      return;
    }

    this.deliver(tenant, event, room, data);
    if (action === 'relay') {
      this.bus.publish(tenantEventChannel(this.keyPrefix, tenant, 'api'), { kind: 'client', event, room, data });
    }
  }

  private deliver(tenant: string, event: string, room: string | undefined, data: unknown[]) {
    const target = room === undefined ? tenantRoom(tenant) : tenantUserRoom(tenant, room);
    this.deps
      .server()
      ?.to(target)
      .emit(event, ...data);
  }

  private receive(channel: string, raw: string) {
    const tenant = tenantFromEventChannel(this.keyPrefix, channel, 'api');
    if (!tenant) {
      this.drops.drop('Dropped an event message from a channel that is not one tenant');
      return;
    }

    const parsed = parseEventMessage(raw);
    if (!parsed.ok) {
      this.drops.drop(`Dropped an event message for tenant ${tenant}: ${parsed.reason}`);
      return;
    }

    const { message } = parsed;
    if (message.origin === this.bus.instanceId) {
      return;
    }

    if (message.kind === 'client') {
      try {
        this.receiveClient(tenant, message);
      } catch (error) {
        // Whatever the socket layer chokes on is something a worker sent: same limiter as any other drop.
        this.drops.drop(`Dropped ${JSON.stringify(message.event)} for tenant ${tenant}: ${(error as Error)?.message}`);
      }
    } else {
      this.receiveServer(tenant, message).catch((error: Error) => {
        this.drops.drop(`Dropped ${JSON.stringify(message.event)} for tenant ${tenant}: ${error?.message}`);
      });
    }
  }

  private receiveClient(tenant: string, { event, room, data }: TenantEventMessage) {
    if (clientEventAction(event) !== 'relay') {
      this.drops.drop(`Dropped client event ${JSON.stringify(event)} for tenant ${tenant}: not relayed`);
      return;
    }
    this.deliver(tenant, event, room, data);
  }

  private async receiveServer(tenant: string, { event, room, data }: TenantEventMessage) {
    if (!isWorkerToApiEvent(event)) {
      this.drops.drop(`Dropped server event ${JSON.stringify(event)} for tenant ${tenant}: not accepted from a worker`);
      return;
    }
    if (room !== undefined) {
      this.drops.drop(`Dropped server event ${event} for tenant ${tenant}: it takes no room`);
      return;
    }
    const args = WORKER_TO_API_EVENTS[event].safeParse(data);
    if (!args.success) {
      this.drops.drop(`Dropped server event ${event} for tenant ${tenant}: invalid arguments`);
      return;
    }

    let resolved;
    try {
      resolved = await this.deps.registry.resolve(tenant);
    } catch {
      this.drops.drop(`Dropped server event ${event}: tenant ${tenant} is not served here`);
      return;
    }

    await runAsTenant(resolved, () => this.deps.dispatch(event, args.data));
  }
}
