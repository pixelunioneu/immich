import { Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { AssetResponseDto } from 'src/dtos/asset-response.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { NotificationDto } from 'src/dtos/notification.dto.js';
import { ReleaseEventV1, ServerVersionResponseDto } from 'src/dtos/server.dto.js';
import { SyncAssetEditV1, SyncAssetExifV1, SyncAssetV2 } from 'src/dtos/sync.dto.js';
import { EventRepository, type AppRestartEvent, type ArgsOf } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { createTenantEvents, isSharedProcess } from 'src/tenancy/events/create-tenant-events.js';
import { connectSharedClient } from 'src/tenancy/events/handshake.js';
import type { TenantEvents } from 'src/tenancy/events/tenant-events.js';
import { sharedApiSettings } from 'src/tenancy/shared-mode.js';
import { TenantRegistry } from 'src/tenancy/tenant-registry.js';
import { handlePromiseError } from 'src/utils/misc.js';

export const serverEvents = [
  'ConfigUpdate',
  'AppRestart',
  'LibraryCreate',
  'LibraryUpdate',
  'LibraryDelete',
  'HlsSegmentRequest',
  'HlsSegmentResult',
  'HlsHeartbeat',
  'HlsSessionRequest',
  'HlsSessionResult',
  'HlsSessionEnd',
] as const;
export type ServerEvents = (typeof serverEvents)[number];

export interface ClientEventMap {
  on_upload_success: [AssetResponseDto];
  on_user_delete: [string];
  on_asset_delete: [string];
  on_asset_trash: [string[]];
  on_asset_update: [AssetResponseDto];
  on_asset_hidden: [string];
  on_asset_restore: [string[]];
  on_asset_stack_update: string[];
  on_album_update: [string];
  on_person_thumbnail: [string];
  on_server_version: [ServerVersionResponseDto];
  on_config_update: [];
  on_new_release: [ReleaseEventV1];
  on_notification: [NotificationDto];
  on_session_delete: [string];

  AssetUploadReadyV2: [{ asset: SyncAssetV2; exif: SyncAssetExifV1 }];
  AppRestartV1: [AppRestartEvent];
  AssetEditReadyV2: [{ asset: SyncAssetV2; edit: SyncAssetEditV1[] }];
}

export type AuthFn = (client: Socket) => Promise<AuthDto>;

@WebSocketGateway({
  cors: true,
  path: '/api/socket.io',
  transports: ['websocket'],
})
@Injectable()
export class WebsocketRepository implements OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit, OnModuleDestroy {
  private authFn?: AuthFn;
  // PixelUnion: set in shared mode, where every send goes through the tenant event channels.
  private tenantEvents?: TenantEvents;

  @WebSocketServer()
  private server?: Server;

  constructor(
    private eventRepository: EventRepository,
    private logger: LoggingRepository,
    // PixelUnion: only provided in a shared API.
    @Optional() private tenantRegistry?: TenantRegistry,
  ) {
    this.logger.setContext(WebsocketRepository.name);
  }

  // PixelUnion: in shared mode there is no socket.io cluster to send through; a process that has
  // not started its tenant events yet refuses to send, it never falls back to the bare rooms.
  private shared(): TenantEvents | null {
    if (!isSharedProcess()) {
      return null;
    }
    if (!this.tenantEvents) {
      throw new Error('Shared mode: the tenant events are not running');
    }
    return this.tenantEvents;
  }

  async onModuleDestroy() {
    // PixelUnion: close the event bus connections.
    await this.tenantEvents?.close();
  }

  afterInit(server: Server) {
    this.logger.log('Initialized websocket server');

    // PixelUnion: shared mode listens on the tenant event channels instead of server events.
    this.tenantEvents =
      createTenantEvents(
        {
          logger: this.logger,
          server: () => this.server,
          registry: this.tenantRegistry,
          dispatch: (name, args) =>
            this.eventRepository.onEvent({ name: name as any, args: args as any, server: true }),
        },
        serverEvents,
      ) ?? undefined;
    if (this.tenantEvents) {
      handlePromiseError(this.tenantEvents.start(), this.logger);
      return;
    }

    for (const event of serverEvents) {
      server.on(event, (...args: ArgsOf<any>) => {
        this.logger.debug(`Server event: ${event} (receive)`);
        handlePromiseError(this.eventRepository.onEvent({ name: event, args, server: true }), this.logger);
      });
    }
  }

  async handleConnection(client: Socket) {
    try {
      // PixelUnion: a shared API takes the tenant from the handshake's Host header.
      if (this.shared()) {
        return await this.handleSharedConnection(client);
      }

      this.logger.log(`Websocket Connect:    ${client.id}`);
      const auth = await this.authenticate(client);
      await client.join(auth.user.id);
      if (auth.session) {
        await client.join(auth.session.id);
      }
      await this.eventRepository.emit('WebsocketConnect', { userId: auth.user.id });
    } catch (error: Error | any) {
      this.logger.error(`Websocket connection error: ${error}`, error?.stack);
      client.emit('error', 'unauthorized');
      client.disconnect();
    }
  }

  private async handleSharedConnection(client: Socket) {
    try {
      if (!this.tenantRegistry) {
        throw new Error('no tenant registry');
      }
      this.logger.log(`Websocket Connect:    ${client.id}`);
      await connectSharedClient(client, {
        baseDomain: sharedApiSettings().baseDomain,
        registry: this.tenantRegistry,
        authenticate: (socket) => this.authenticate(socket),
        onConnected: (userId) => this.eventRepository.emit('WebsocketConnect', { userId }),
      });
    } catch (error: Error | any) {
      // The client gets the answer of a bad login whatever the reason; the log has the detail.
      this.logger.error(`Websocket connection error: ${error}`);
      client.emit('error', 'unauthorized');
      client.disconnect();
    }
  }

  async handleDisconnect(client: Socket) {
    this.logger.log(`Websocket Disconnect: ${client.id}`);
    await client.leave(client.nsp.name);
  }

  clientSend<T extends keyof ClientEventMap>(event: T, room: string, ...data: ClientEventMap[T]) {
    // PixelUnion: scoped to the tenant in context.
    const shared = this.shared();
    if (shared) {
      return shared.clientSend(event, room, ...data);
    }
    this.server?.to(room).emit(event, ...data);
  }

  clientBroadcast<T extends keyof ClientEventMap>(event: T, ...data: ClientEventMap[T]) {
    // PixelUnion: scoped to the tenant in context.
    const shared = this.shared();
    if (shared) {
      return shared.clientBroadcast(event, ...data);
    }
    this.server?.emit(event, ...data);
  }

  serverSend<T extends ServerEvents>(event: T, ...args: ArgsOf<T>): void {
    this.logger.debug(`Server event: ${event} (send)`);
    // PixelUnion: only HLS requests, to the worker of the tenant in context.
    const shared = this.shared();
    if (shared) {
      return shared.serverSend(event, ...args);
    }
    this.server?.serverSideEmit(event, ...args);
  }

  setAuthFn(fn: (client: Socket) => Promise<AuthDto>) {
    this.authFn = fn;
  }

  private async authenticate(client: Socket) {
    if (!this.authFn) {
      throw new Error('Auth function not set');
    }

    return this.authFn(client);
  }
}
