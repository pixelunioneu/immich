import { isRoomId } from 'src/tenancy/events/event-message.js';
import { isTenantName } from 'src/tenancy/shared-settings.js';

/**
PixelUnion: socket room names in shared mode.

A single-tenant server names a room by the bare user or session id. Shared, the same id can
exist in two tenants, so every room carries its tenant: `t:<tenant>` for everyone of a tenant
and `t:<tenant>:<id>` for one user or session. A tenant name has no `:` in it, so the two
forms cannot be mistaken for each other, and no socket is ever in a bare id room.
*/

const checkedTenant = (tenant: string) => {
  if (!isTenantName(tenant)) {
    throw new Error('Refusing to name a room after an unvalidated tenant name');
  }
  return tenant;
};

export const tenantRoom = (tenant: string) => `t:${checkedTenant(tenant)}`;

export const tenantUserRoom = (tenant: string, id: string) => {
  if (!isRoomId(id)) {
    throw new Error('Refusing to name a room after something that is not an id');
  }
  return `${tenantRoom(tenant)}:${id}`;
};

const TENANT_ROOM = /^t:([^:]+)$/;

/** The tenant a room is the room of, or undefined for a user room or anything else. */
export const tenantOfRoom = (room: string): string | undefined => {
  const name = TENANT_ROOM.exec(room)?.[1];
  return name !== undefined && isTenantName(name) ? name : undefined;
};
