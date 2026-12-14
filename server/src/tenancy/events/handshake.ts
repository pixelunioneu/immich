import type { Socket } from 'socket.io';
import { tenantRoom, tenantUserRoom } from 'src/tenancy/events/rooms.js';
import { runAsTenant } from 'src/tenancy/tenant-context.js';
import { hasSingleHostHeader, tenantFromHost, type Tenant } from 'src/tenancy/tenant.js';

/**
PixelUnion: the way a socket gets into a shared API.

The tenant is the raw `Host` header of the handshake request, the same rule the HTTP entry
uses: a forwarded-host header is somebody's claim, not a route. Whatever goes wrong, for
whatever reason, the caller gets one failure and sends the one answer a bad login gets.
*/

export interface HandshakeDeps {
  baseDomain: string;
  registry: { resolve(name: string): Promise<Tenant> };
  /** Authenticates the handshake. Runs inside the tenant's context. */
  authenticate(client: Socket): Promise<{ user: { id: string }; session?: { id: string } | null }>;
  /** Announces the connection. Runs inside the tenant's context, after the rooms are joined. */
  onConnected(userId: string): Promise<void>;
}

export const connectSharedClient = async (client: Socket, deps: HandshakeDeps): Promise<{ tenant: string }> => {
  const name = hasSingleHostHeader(client.request?.rawHeaders)
    ? tenantFromHost(client.handshake.headers.host, deps.baseDomain)
    : null;
  if (!name) {
    throw new Error('no tenant in the Host header');
  }
  const tenant = await deps.registry.resolve(name);

  await runAsTenant(tenant, async () => {
    const auth = await deps.authenticate(client);
    await client.join(tenantRoom(tenant.name));
    await client.join(tenantUserRoom(tenant.name, auth.user.id));
    if (auth.session) {
      await client.join(tenantUserRoom(tenant.name, auth.session.id));
    }
    await deps.onConnected(auth.user.id);
  });

  return { tenant: tenant.name };
};
