import type { ClientEventMap, ServerEvents } from 'src/repositories/websocket.repository.js';
import { clientEventAction } from 'src/tenancy/events/client-events.js';
import { DropLog, type TenantEventBus } from 'src/tenancy/events/event-bus.js';
import { isRoomId, parseEventMessage } from 'src/tenancy/events/event-message.js';
import { API_TO_WORKER_EVENTS, isWorkerToApiEvent } from 'src/tenancy/events/server-events.js';
import type { TenantEvents, TenantEventsDeps } from 'src/tenancy/events/tenant-events.js';
import { tenantEventChannel } from 'src/tenancy/shared-settings.js';

/**
PixelUnion: live events of a tenant's worker, next to a shared API.

A worker has one tenant and no socket clients. What it would tell its clients goes to its own
tenant's `api` channel, where the API delivers it to that tenant only. The answers to HLS
requests go there too. It listens on the tenant's `worker` channel and acts on nothing but the
HLS requests a shared API sends there.

Other server events (config updates, restarts, library changes) do not cross processes in this
mode at all: a shared API never sends them, and a worker that would run them on the word of
its channel could be restarted or reconfigured by anything able to publish there. They are
neither sent nor accepted.
*/
export class SharedWorkerEvents implements TenantEvents {
  private drops: DropLog;

  constructor(
    private bus: TenantEventBus,
    private keyPrefix: string,
    private tenant: string,
    /** Server events this process may dispatch when one arrives. */
    private serverEvents: readonly string[],
    private deps: TenantEventsDeps,
  ) {
    this.drops = new DropLog((line) => this.deps.logger.warn(line));
  }

  private channel(to: 'api' | 'worker') {
    return tenantEventChannel(this.keyPrefix, this.tenant, to);
  }

  async start() {
    await this.bus.subscribe(this.channel('worker'), (_channel, raw) => this.receive(raw));
  }

  clientSend<T extends keyof ClientEventMap>(event: T, room: string, ...data: ClientEventMap[T]) {
    if (!isRoomId(room)) {
      this.deps.logger.warn(`Not sending ${event}: the room is not an id`);
      return;
    }
    this.sendClient(event, room, data);
  }

  clientBroadcast<T extends keyof ClientEventMap>(event: T, ...data: ClientEventMap[T]) {
    this.sendClient(event, undefined, data);
  }

  serverSend(event: ServerEvents, ...args: unknown[]) {
    if (!isWorkerToApiEvent(event)) {
      this.deps.logger.debug(`Not sending server event ${event}: it does not leave a worker next to a shared API`);
      return;
    }
    this.bus.publish(this.channel('api'), { kind: 'server', event, data: args });
  }

  async close() {
    await this.bus.close();
  }

  private sendClient(event: string, room: string | undefined, data: unknown[]) {
    if (clientEventAction(event) !== 'relay') {
      this.deps.logger.warn(`Not sending client event ${event}: it does not leave a worker`);
      return;
    }
    this.bus.publish(this.channel('api'), { kind: 'client', event, room, data });
  }

  private receive(raw: string) {
    const parsed = parseEventMessage(raw);
    if (!parsed.ok) {
      this.drops.drop(`Dropped an event message: ${parsed.reason}`);
      return;
    }

    const { message } = parsed;
    if (message.origin === this.bus.instanceId) {
      return;
    }
    if (
      message.kind !== 'server' ||
      message.room !== undefined ||
      !API_TO_WORKER_EVENTS.has(message.event) ||
      !this.serverEvents.includes(message.event)
    ) {
      this.drops.drop(`Dropped ${JSON.stringify(message.event)}: not a server event for this process`);
      return;
    }

    // A handler that fails is the publisher's doing as much as ours: count it like any other drop.
    const failed = (error: unknown) =>
      this.drops.drop(`Dropped ${JSON.stringify(message.event)}: ${(error as Error)?.message}`);
    try {
      Promise.resolve(this.deps.dispatch(message.event, message.data)).catch(failed);
    } catch (error) {
      failed(error);
    }
  }
}
