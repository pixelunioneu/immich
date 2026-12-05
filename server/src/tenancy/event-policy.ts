/**
PixelUnion: what a shared API does with the server's process-level events.

A single-tenant server prepares its tenant at boot (`AppBootstrap`, `ConfigInit`), follows
config changes (`ConfigUpdate`) and restarts itself for maintenance (`AppRestart`). A shared
API has no tenant at boot and must never be restarted or reconfigured by one, so each of
those handlers is either run as it is, or skipped with a named owner for its work.

Every handler of these events that would run in the API worker has to be listed. An
unlisted one stops the process at start-up: when an upstream release adds a boot task,
somebody decides where its work goes before it runs in a process that serves every tenant.
*/

export type HandlerPolicy = {
  action: 'run' | 'skip';
  /** For a skipped handler: who does its work in shared mode. */
  owner: string;
};

const skip = (owner: string): HandlerPolicy => ({ action: 'skip', owner });

const MIGRATE_HOOK = 'the migrate step that runs before a tenant is routed to this version';
const TENANT_WORKER = "the tenant's own worker, which still boots with one tenant";
const ACTIVATION = 'tenant activation, on the first request for a tenant';
const SCHEDULER =
  "the tenant's own worker, which schedules the nightly jobs itself next to a shared API and has to be running at that time";
const PROCESS = 'this process, from the config template (not tenant data)';

const RUN: HandlerPolicy = { action: 'run', owner: PROCESS };

/** Events whose handlers are classified one by one. */
export const SHARED_API_HANDLER_POLICY: Record<string, Record<string, HandlerPolicy>> = {
  AppBootstrap: {
    // Extension checks, migrations, reindexing: DDL on one database.
    'DatabaseService.onBootstrap': skip(MIGRATE_HOOK),
    // Sets the process-wide media location, writes mount files, may rewrite stored paths.
    'StorageService.onBootstrap': skip(`${ACTIVATION} (media location check); mount files: ${TENANT_WORKER}`),
    // Registers the job handlers, which enqueueing needs. No tenant data.
    'QueueService.onBootstrap': RUN,
    // Reads the tenant's config and writes its onboarding flag.
    'ServerService.onBootstrap': skip(TENANT_WORKER),
    // Seeds a user gauge from one database.
    'TelemetryService.onBootstrap': skip('nobody: a per-tenant user count is not a metric of a shared process'),
    // Loads one tenant's config and announces it. Replaced by `ConfigInit` from the template.
    'SystemConfigService.onBootstrap': skip(PROCESS),
  },
  ConfigInit: {
    // Log level and machine-learning endpoints: the same for every tenant, from the template.
    'SystemConfigService.onConfigInit': RUN,
    // Takes a database lock and creates the nightly cron for one tenant.
    'QueueService.onConfigInit': skip(SCHEDULER),
    // Compiles one tenant's storage template; only jobs use it.
    'StorageTemplateService.onConfigInit': skip(TENANT_WORKER),
  },
  AppShutdown: {
    'QueueService.onShutdown': RUN,
    'SystemConfigService.onShutdown': RUN,
    'LibraryService.onShutdown': RUN,
    'MetadataService.onShutdown': RUN,
  },
};

/**
Events a shared API refuses outright: emitting one is an error and none of their handlers
are registered. Each would reconfigure or stop a process that serves every tenant, or send
something to every node on the bus.
*/
export const SHARED_API_REFUSED_EVENTS: Record<string, string> = {
  AppRestart: 'would exit a process that serves every tenant',
  ConfigUpdate: "a tenant's config comes from the template and its record, not from a runtime update",
  LibraryCreate: 'external libraries are not available on a shared API',
  LibraryUpdate: 'external libraries are not available on a shared API',
  LibraryDelete: 'external libraries are not available on a shared API',
};

export class SharedEventRefusedError extends Error {
  constructor(event: string) {
    super(`Event ${event} is refused on a shared API: ${SHARED_API_REFUSED_EVENTS[event]}`);
    this.name = 'SharedEventRefusedError';
  }
}

export const assertSharedApiEventAllowed = (event: string) => {
  if (Object.hasOwn(SHARED_API_REFUSED_EVENTS, event)) {
    throw new SharedEventRefusedError(event);
  }
};

/** Applies the policy to the handlers discovered for the API worker. */
export const applySharedApiEventPolicy = <T extends { event: string; label: string }>(items: T[]): T[] => {
  const unclassified: string[] = [];
  const kept = items.filter(({ event, label }) => {
    if (Object.hasOwn(SHARED_API_REFUSED_EVENTS, event)) {
      return false;
    }
    const policy = SHARED_API_HANDLER_POLICY[event];
    if (!policy) {
      return true;
    }
    const entry = policy[label];
    if (!entry) {
      unclassified.push(`${event}: ${label}`);
      return false;
    }
    return entry.action === 'run';
  });

  if (unclassified.length > 0) {
    throw new Error(
      `Shared mode: these boot handlers have no policy in src/tenancy/event-policy.ts: ${unclassified.join(', ')}`,
    );
  }

  return kept;
};
