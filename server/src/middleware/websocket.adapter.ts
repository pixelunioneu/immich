import { INestApplicationContext } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { Redis } from 'ioredis';
import { ServerOptions } from 'socket.io';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { varyEngineHeaders } from 'src/tenancy/response-headers.js';
import { isSharedApi, isSharedWorker } from 'src/tenancy/shared-mode.js';

export class WebSocketAdapter extends IoAdapter {
  constructor(private app: INestApplicationContext) {
    super(app);
  }

  createIOServer(port: number, options?: ServerOptions): any {
    const { redis } = this.app.get(ConfigRepository).getEnv();
    const server = super.createIOServer(port, options);
    // PixelUnion: the Redis adapter joins every process on one Valkey into a single cluster,
    // in which any member can fire server events in any other. A shared API stays out of it, and
    // so does a tenant's worker next to one: it has no socket clients, and the cluster spans tenants.
    if (isSharedApi() || isSharedWorker()) {
      // The handshake and polling responses go out below the Express middleware: `Vary: Host` here.
      if (isSharedApi()) {
        varyEngineHeaders(server);
      }
      return server;
    }
    const pubClient = new Redis(redis);
    const subClient = pubClient.duplicate();
    const isImmichSocket = !options?.path || options.path === '/api/socket.io';
    const adapterOpts = {
      key: isImmichSocket ? undefined : `socket.io` + options.path,
    };
    server.adapter(createAdapter(pubClient, subClient, adapterOpts));
    return server;
  }
}
