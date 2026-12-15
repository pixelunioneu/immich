import type { NextFunction, Request, Response } from 'express';
import { sharedResponseHeaders } from 'src/tenancy/response-headers.js';
import { runAsTenant, setRequestTenant } from 'src/tenancy/tenant-context.js';
import { withTenantAttributes } from 'src/tenancy/tenant-observability.js';
import { TenantRefusedError, TenantRegistry } from 'src/tenancy/tenant-registry.js';
import { hasSingleHostHeader, tenantFromHost, type Tenant } from 'src/tenancy/tenant.js';

/**
PixelUnion: the way into a shared API. Mounted before everything else.

Every request is answered here or leaves here with a tenant: there is no path through this
middleware that reaches the application without one.
*/

/** Answered without a tenant, for the probes of whatever runs this process. */
export const PROBE_PATH = '/api/server/ping';

export interface TenantMiddlewareOptions {
  baseDomain: string;
  registry: TenantRegistry;
  onRefused?: (info: { tenant: string | null; status: number; reason: string; error?: unknown }) => void;
}

const MESSAGES: Record<number, string> = {
  404: 'Not Found',
  421: 'Misdirected Request',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

const refuse = (res: Response, status: number) => {
  // The same body whatever the reason: a caller learns nothing about which tenants exist.
  res.status(status).json({ message: MESSAGES[status] ?? 'Error', statusCode: status });
};

export const tenantMiddleware = ({ baseDomain, registry, onRefused }: TenantMiddlewareOptions) => {
  return (req: Request, res: Response, next: NextFunction): void => {
    // Before anything is answered, refusals and the probe included: `Vary: Host` on every response.
    sharedResponseHeaders(req, res);

    if (req.method === 'GET' && req.path === PROBE_PATH) {
      res.status(200).json({ res: 'pong' });
      return;
    }

    // The raw header, on purpose. `req.hostname` honours X-Forwarded-Host once the app trusts
    // a proxy, and the tenant must not be something a client can put in a header of its choice.
    // Node keeps the first of two Host headers; whatever sits in front of it may have read the other.
    const name = hasSingleHostHeader(req.rawHeaders) ? tenantFromHost(req.headers.host, baseDomain) : null;
    if (!name) {
      onRefused?.({ tenant: null, status: 404, reason: 'no_tenant_in_host' });
      refuse(res, 404);
      return;
    }

    const enter = async () => {
      let tenant: Tenant;
      try {
        tenant = await registry.resolve(name);
      } catch (error) {
        const refused = error instanceof TenantRefusedError;
        const status = refused ? error.status : 500;
        onRefused?.({ tenant: name, status, reason: refused ? error.reason : 'activation_error', error });
        refuse(res, status);
        return;
      }

      // Only the lookup above is guarded: an error from the application below belongs to
      // the application's own error handling, not to a refusal.
      setRequestTenant(req, tenant);
      runAsTenant(tenant, () => withTenantAttributes(tenant.name, () => next()));
    };

    enter().catch((error: unknown) => next(error));
  };
};
