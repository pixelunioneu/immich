import { ConfigRepository } from 'src/repositories/config.repository.js';
import { TenantEventBus } from 'src/tenancy/events/event-bus.js';
import { SharedApiEvents } from 'src/tenancy/events/shared-api-events.js';
import { SharedWorkerEvents } from 'src/tenancy/events/shared-worker-events.js';
import type { SharedApiEventsDeps, TenantEvents, TenantEventsDeps } from 'src/tenancy/events/tenant-events.js';
import { isSharedApi, isSharedWorker, sharedSettings } from 'src/tenancy/shared-mode.js';

/** Whether this process takes part in shared mode at all, as an API or as a tenant's worker. */
export const isSharedProcess = () => isSharedApi() || isSharedWorker();

/**
The events of this process: for a shared API, or for a tenant's worker. Returns null in
neither case, so that a caller can tell "run as ever" from "shared". The bus connections are
built from the same Redis options as the rest of the process.
*/
export const createTenantEvents = (
  deps: TenantEventsDeps & Partial<Pick<SharedApiEventsDeps, 'server' | 'registry'>>,
  serverEvents: readonly string[],
): TenantEvents | null => {
  const { redis } = new ConfigRepository().getEnv();
  const { keyPrefix, worker } = sharedSettings();

  if (isSharedApi()) {
    if (!deps.server || !deps.registry) {
      throw new Error('A shared API needs its socket server and tenant registry');
    }
    return new SharedApiEvents(new TenantEventBus(redis, deps.logger), keyPrefix, {
      ...deps,
      server: deps.server,
      registry: deps.registry,
    });
  }

  if (isSharedWorker()) {
    if (!worker) {
      throw new Error('A shared worker needs PU_TENANT_NAME');
    }
    return new SharedWorkerEvents(new TenantEventBus(redis, deps.logger), keyPrefix, worker.tenant, serverEvents, deps);
  }

  return null;
};
