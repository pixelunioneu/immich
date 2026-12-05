import { ClsServiceManager, type ClsService } from 'nestjs-cls';
import type { Tenant } from 'src/tenancy/tenant.js';

/**
PixelUnion: which tenant the running code is working for, in shared mode.

There are two ways to know. The explicit one is `runAsTenant(tenant, fn)`: everything that
does not start as an HTTP request (a socket handshake, an event from a worker, activation)
names its tenant this way. The ambient one is `currentTenant()`, which reads what
`runAsTenant` or the request middleware put in the async context.

Both fail closed. There is no default tenant: code that asks for one outside a tenant
context gets an error, never somebody's data.
*/

const TENANT_KEY = 'pu.tenant';

/** Where the entry middleware pins the tenant on the request object. */
const REQUEST_TENANT = Symbol('pu.tenant');

type WithTenant = { [REQUEST_TENANT]?: Tenant };

export class NoTenantContextError extends Error {
  constructor(what = 'this operation') {
    super(`No tenant in context for ${what}`);
    this.name = 'NoTenantContextError';
  }
}

export class TenantSwitchError extends Error {
  constructor() {
    super('Refusing to switch tenant inside a tenant context');
    this.name = 'TenantSwitchError';
  }
}

const cls = () => ClsServiceManager.getClsService();

/** The tenant of the running code, or undefined. Only for labelling logs and traces. */
export const peekTenant = (): Tenant | undefined => {
  const service = cls();
  return service.isActive() ? service.get<Tenant | undefined>(TENANT_KEY) : undefined;
};

/** The tenant of the running code. Throws when there is none. */
export const currentTenant = (what?: string): Tenant => {
  const tenant = peekTenant();
  if (!tenant) {
    throw new NoTenantContextError(what);
  }
  return tenant;
};

/**
Runs `fn` for `tenant`. Everything `fn` starts, awaited or not, sees that tenant.
Naming a different tenant from inside a tenant context is a bug, and is refused.
*/
export const runAsTenant = <T>(tenant: Tenant, fn: () => T): T => {
  const active = peekTenant();
  if (active && active.name !== tenant.name) {
    throw new TenantSwitchError();
  }

  const service = cls();
  return service.run({ ifNested: 'inherit' }, () => {
    service.set(TENANT_KEY, tenant);
    return fn();
  });
};

/** Pins the tenant on the request. Done once, by the entry middleware. */
export const setRequestTenant = (request: object, tenant: Tenant) => {
  const target = request as WithTenant;
  if (target[REQUEST_TENANT] && target[REQUEST_TENANT].name !== tenant.name) {
    throw new TenantSwitchError();
  }
  Object.defineProperty(target, REQUEST_TENANT, { value: tenant, writable: false, enumerable: false });
};

export const peekRequestTenant = (request: object): Tenant | undefined => (request as WithTenant)[REQUEST_TENANT];

/**
The tenant the entry middleware resolved for this request. For code that holds the request
but may have lost the async context: stream callbacks of an upload, for one.
*/
export const requestTenant = (request: object): Tenant => {
  const tenant = peekRequestTenant(request);
  if (!tenant) {
    throw new NoTenantContextError('this request');
  }
  return tenant;
};

/**
Called from the CLS middleware's setup, which opens the context Nest's handlers run in.
Body parsing happens before it and can drop the context the entry middleware opened, so
the tenant is carried over on the request object.
*/
export const copyRequestTenantToContext = (service: ClsService, request: object) => {
  const tenant = peekRequestTenant(request);
  if (tenant) {
    service.set(TENANT_KEY, tenant);
  }
};
