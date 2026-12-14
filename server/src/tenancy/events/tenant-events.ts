import type { Server } from 'socket.io';
import type { ClientEventMap, ServerEvents } from 'src/repositories/websocket.repository.js';
import type { BusLogger } from 'src/tenancy/events/event-bus.js';
import type { Tenant } from 'src/tenancy/tenant.js';

/**
PixelUnion: what `WebsocketRepository` hands its work to in shared mode.

The repository keeps its shape; in shared mode each of its sends goes through one of these.
`SharedApiEvents` is the API process, `SharedWorkerEvents` a tenant's worker next to it.
*/
export interface TenantEvents {
  /** Subscribes to the channels this process listens on. */
  start(): Promise<void>;
  clientSend<T extends keyof ClientEventMap>(event: T, room: string, ...data: ClientEventMap[T]): void;
  clientBroadcast<T extends keyof ClientEventMap>(event: T, ...data: ClientEventMap[T]): void;
  serverSend(event: ServerEvents, ...args: unknown[]): void;
  close(): Promise<void>;
}

/** What the events need from the process they run in, handed over by the repository. */
export interface TenantEventsDeps {
  logger: BusLogger & { debug(message: string): void };
  /** Runs the handlers of a server event received from a peer. */
  dispatch(name: string, args: unknown[]): Promise<void>;
}

export interface SharedApiEventsDeps extends TenantEventsDeps {
  /** The socket.io server. Read when needed: it does not exist before the gateway starts. */
  server: () => Server | undefined;
  registry: {
    resolve(name: string): Promise<Tenant>;
    /** Calls back when a tenant stops being served here; returns the way to stop. */
    onRefused(listener: (name: string, reason: string) => void): () => void;
  };
  /** How often the tenants with an open socket are checked again. Defaults to 5 seconds. */
  socketCheckIntervalMs?: number;
}
