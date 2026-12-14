/**
PixelUnion shared mode invariants.

Shared mode (one API process for many tenants, `src/tenancy`) rests on a short list of facts
about the rest of the server: where it keeps state, where it touches files, where it reads
the environment, which events cross process boundaries. An upstream merge can change any of
those without breaking compilation or a test. This spec pins them to lists that were looked
at. When it fails after a merge, look at the new thing and decide what it means for a process
that serves many tenants: make it per tenant (`perTenant`, the tenant storage repository, the
tenant config), or add it to the list here with the reason it is safe. Do not add to a list
without a reason.
*/
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serverEvents } from 'src/repositories/websocket.repository.js';
import { SHARED_API_REFUSED_EVENTS } from 'src/tenancy/event-policy.js';
import { API_TO_WORKER_EVENTS, WORKER_TO_API_EVENTS } from 'src/tenancy/events/server-events.js';

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const read = (path: string) => readFileSync(join(serverRoot, path), 'utf8');

const walk = (dir: string): string[] => {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    if (statSync(fullPath).isDirectory()) {
      results.push(...walk(fullPath));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.spec.ts')) {
      results.push(relative(serverRoot, fullPath));
    }
  }
  return results;
};

/**
Code that never runs in a shared API process, or that is the shared mode itself. Schema and
SQL tooling have no runtime state, commands and the maintenance worker are other processes
(a shared API refuses to start as either), `bin` is build tooling.
*/
const OUT_OF_SCOPE = ['src/tenancy/', 'src/schema/', 'src/sql-tools/', 'src/commands/', 'src/maintenance/', 'src/bin/'];

const sources = walk(join(serverRoot, 'src')).filter((file) =>
  OUT_OF_SCOPE.every((prefix) => !file.startsWith(prefix)),
);

const matches = (pattern: RegExp) => {
  const found: string[] = [];
  for (const file of sources) {
    for (const line of read(file).split('\n')) {
      const match = pattern.exec(line);
      if (match) {
        found.push(`${file}: ${match[1]}`);
      }
    }
  }
  return found.toSorted();
};

const expectExactly = (found: string[], allowed: Record<string, string>) => {
  expect(found.filter((item) => !(item in allowed))).toEqual([]);
  // An entry that no longer matches anything is stale: remove it, so the list stays honest.
  expect(Object.keys(allowed).filter((item) => !found.includes(item))).toEqual([]);
};

describe('PixelUnion shared mode invariants', () => {
  describe('state kept for the whole process', () => {
    it('has no module-level variable that was not looked at', () => {
      expectExactly(matches(/^(?:export )?let (\w+)/), {
        'src/utils/config.ts: config': 'not used on a shared API: getConfig goes to the per-tenant config first',
        'src/utils/config.ts: lastUpdated': 'same as config',
        'src/repositories/logging.repository.ts: appName': 'the worker name of the process',
        'src/repositories/logging.repository.ts: logLevels': 'set from the template config, the same for all tenants',
        'src/repositories/telemetry.repository.ts: instance': 'the telemetry SDK of the process',
        'src/repositories/telemetry.repository.ts: metricsServer': 'the metrics listener of the process',
        'src/repositories/config.repository.ts: cached': 'the environment of the process',
        'src/repositories/database.repository.ts: cachedVectorExtension':
          'a shared API requires DB_VECTOR_EXTENSION, so it never depends on which tenant was asked first',
        'src/cores/storage.core.ts: instance': 'holds repositories, no tenant data',
        'src/cores/storage.core.ts: mediaLocation':
          'not used on a shared API: getMediaLocation reads the tenant, setMediaLocation throws',
      });
    });

    it('has no module-level collection or lock that was not looked at', () => {
      expectExactly(
        matches(
          /^(?:export )?const (\w+)(?: *:[^=]+)? = (?:new (?:Map|Set|WeakMap|AsyncLock|LRUMap|LRUCache)\b|\[\]|\{\}|Object\.create\()/,
        ),
        {
          'src/decorators.ts: extraModels':
            'filled by decorators at start-up for the API documentation, no tenant data',
          'src/utils/mime-types.ts: possiblyAnimatedImageExtensions': 'constant',
          'src/utils/mime-types.ts: heifImageExtensions': 'constant',
          'src/utils/mime-types.ts: transparentCapableExtensions': 'constant',
          'src/utils/mime-types.ts: profileExtensions': 'constant',
          'src/utils/config.ts: asyncLock': 'not used on a shared API: guards the single-tenant config build only',
          'src/utils/pu-database-restore.ts: DATABASE_RESTORE_ACTIONS': 'constant',
          'src/repositories/config.repository.ts: WORKER_TYPES': 'constant',
          'src/repositories/config.repository.ts: TELEMETRY_TYPES': 'constant',
          'src/dtos/config.dto.ts: visibleSchemas': 'derived from the config schema, no tenant data',
        },
      );
    });

    it('has no collection in a service or repository field that was not looked at', () => {
      // Collections, but also the scalars a service keeps between calls (null, numbers, booleans, strings): a
      // lock flag or a timer handle is process state as much as a Map is.
      const pattern =
        /^\s+(?:(?:private|protected|public|readonly|static) )+(\w+)(?: *:[^=]+)? = (?:new (?:Map|Set|WeakMap|AsyncLock|LRUMap|LRUCache|PendingEvents)\b|\{\}|\[\]|(?:null|undefined|true|false|-?\d[\d_.]*|'[^']*'|"[^"]*") *;? *$)/;
      expectExactly(matches(pattern), {
        'src/decorators.ts: hasDeprecated': 'set while building the API documentation at start-up, no tenant data',
        'src/repositories/telemetry.repository.ts: enabled': 'whether the telemetry SDK of the process is on',
        'src/repositories/job.repository.ts: microservicesPresent':
          'whether this process has a microservices worker to hand jobs to; the same for all tenants',
        'src/services/integrity.service.ts: integrityLock':
          'a database lock taken on ConfigInit of the microservices worker, which a shared API never runs',
        'src/services/database-backup.service.ts: backupLock':
          'a database lock taken on bootstrap by jobs and blocked routes only',
        'src/services/queue.service.ts: nightlyJobsLock':
          'a database lock; a shared API returns before taking it, next to a tenant its worker takes it',
        'src/services/library.service.ts: watchLibraries': 'library watching, microservices worker only',
        'src/services/library.service.ts: lock':
          'the library database lock, taken on ConfigInit of the microservices worker only',
        'src/services/transcoding.service.ts: cleanupInterval':
          'timer handle of the microservices worker, cleared on its shutdown',
        'src/services/notification.service.ts: albumUpdateEmailDelayMs': 'constant',
        'src/services/transcoding.service.ts: sessions':
          'worker only: HLS sessions of the tenant the worker belongs to',
        'src/repositories/job.repository.ts: workers': 'worker only: a shared API starts no queue workers',
        'src/repositories/job.repository.ts: handlers': 'job name to handler, the same for all tenants',
        'src/repositories/machine-learning.repository.ts: healthyMap':
          'health of the machine-learning endpoints of the template config, no tenant data',
        'src/repositories/event.repository.ts: emitHandlers': 'event name to handlers, the same for all tenants',
        'src/repositories/oauth.repository.ts: jwksClients':
          'keyed by the key set URL of an identity provider; public keys, and a tenant only asks for its own issuer',
        'src/repositories/plugin.repository.ts: pluginMap': 'worker only: plugins are loaded at worker bootstrap',
        'src/utils/tasks.ts: tasks': 'a local helper object, not shared',
        'src/decorators.ts: items': 'builds API documentation at start-up, no tenant data',
        'src/utils/event.ts: pending': 'inside PendingEvents; its users on the API are per tenant (hls.service.ts)',
      });
    });

    it('keeps the per-tenant fields per tenant', () => {
      // These were plain fields upstream. A merge that takes upstream's line back makes them shared again.
      for (const [file, needle] of [
        ['src/services/hls.service.ts', 'private pendingSegments = perTenant('],
        ['src/services/hls.service.ts', 'private pendingSessions = perTenant('],
        ['src/services/hls.service.ts', 'private sessions = perTenant('],
        ['src/services/search.service.ts', 'private embeddingCache = perTenant('],
        ['src/repositories/database.repository.ts', 'private readonly asyncLock = perTenant('],
        ['src/repositories/database.repository.ts', 'export const probes: Record<VectorIndex, number> = perTenant('],
      ]) {
        expect(read(file), `${file} should contain ${needle}`).toContain(needle);
      }
    });
  });

  describe('files', () => {
    it('touches the file system directly only where it was looked at', () => {
      const found = sources.filter((file) => /from 'node:fs(?:\/promises)?'/.test(read(file))).toSorted();
      expectExactly(found, {
        'src/app.common.ts': 'static web files of the process',
        'src/constants.ts': 'build metadata of the process',
        'src/repositories/config.repository.ts': 'files of the process (build info, resource paths)',
        'src/repositories/crypto.repository.ts': 'hashFile is used by jobs only, and refuses on a shared API',
        'src/repositories/database.repository.ts': 'the migrations folder of the build',
        'src/repositories/machine-learning.repository.ts': 'reads images to send them for inference, jobs only',
        'src/repositories/map.repository.ts': 'geodata files of the process',
        'src/repositories/media.repository.ts': 'replaced by the tenant media repository on a shared API',
        'src/repositories/process.repository.ts': 'spawns child processes, jobs only',
        'src/repositories/pu-api.repository.ts': 'the service account token of the process',
        'src/repositories/server-info.repository.ts': 'build and version files of the process',
        'src/repositories/storage.repository.ts': 'replaced by the tenant storage repository on a shared API',
        'src/repositories/system-metadata.repository.ts': 'reads the config file of the process',
        'src/services/api.service.ts': 'the web index file of the process',
        'src/services/hls.service.ts': 'only the access mode constants',
        'src/services/library.service.ts': 'external libraries, worker only and their routes are blocked',
        'src/services/metadata.service.ts': 'metadata extraction, jobs only',
        'src/utils/file.ts': 'sendFile, which goes through the tenant storage on a shared API',
        'src/utils/misc.ts': 'reads files of the process at start-up',
        'src/utils/storage.ts': 'media location detection at single-tenant start-up',
      });
    });
  });

  describe('environment', () => {
    it('reads process.env only where it was looked at', () => {
      const found = sources.filter((file) => read(file).includes('process.env')).toSorted();
      expectExactly(found, {
        'src/dtos/config.dto.ts': 'machine-learning defaults at module load, the same for all tenants',
        'src/instrument.ts': 'error reporting set-up of the process',
        'src/main.ts': 'worker set-up of the process',
        'src/repositories/config.repository.ts': 'the one place the environment is parsed',
        'src/repositories/process.repository.ts': 'environment for child processes, jobs only',
        'src/services/database-backup.service.ts': 'database backups: jobs and blocked routes only',
        'src/services/media.service.ts': 'transcoding, jobs only',
        'src/services/pixelunion-auth.service.ts':
          'the token key of a single-tenant process; a shared API takes the key from the tenant secret store',
      });
    });

    it('takes the token key from the tenant secret store on a shared API', () => {
      const source = read('src/services/pixelunion-auth.service.ts');
      const shared = source.indexOf('tenantSecrets().get(currentTenant(');
      const environment = source.indexOf('process.env.IMMICH_KEYCLOAK_TOKEN_ENCRYPTION_KEY');
      expect(shared).toBeGreaterThan(-1);
      expect(source.slice(0, environment)).toContain('isSharedApi()');
      expect(shared).toBeLessThan(environment);
    });
  });

  describe('events between processes', () => {
    it('has classified every server event', () => {
      // A server event is one that a process can make another process run. On a shared API each
      // is either refused, accepted from a tenant's worker, or only ever sent to a tenant's worker.
      const unclassified = serverEvents.filter(
        (event) =>
          !(event in SHARED_API_REFUSED_EVENTS) && !(event in WORKER_TO_API_EVENTS) && !API_TO_WORKER_EVENTS.has(event),
      );
      expect(unclassified).toEqual([]);
    });

    it('accepts nothing from a worker but HLS results', () => {
      expect(Object.keys(WORKER_TO_API_EVENTS).toSorted()).toEqual([
        'HlsSegmentResult',
        'HlsSessionEnd',
        'HlsSessionResult',
      ]);
      for (const event of Object.keys(SHARED_API_REFUSED_EVENTS)) {
        expect(event in WORKER_TO_API_EVENTS, event).toBe(false);
        expect(API_TO_WORKER_EVENTS.has(event), event).toBe(false);
      }
    });

    it('refuses the events that would restart or reconfigure the process', () => {
      expect(Object.keys(SHARED_API_REFUSED_EVENTS)).toEqual(
        expect.arrayContaining(['AppRestart', 'ConfigUpdate', 'LibraryCreate', 'LibraryUpdate', 'LibraryDelete']),
      );
    });

    it('scopes every send of the websocket repository before the unscoped one', () => {
      const source = read('src/repositories/websocket.repository.ts');
      for (const [method, shared, unscoped] of [
        ['clientSend', 'shared.clientSend(', 'this.server?.to(room).emit('],
        ['clientBroadcast', 'shared.clientBroadcast(', 'this.server?.emit('],
        ['serverSend', 'shared.serverSend(', 'this.server?.serverSideEmit('],
      ]) {
        const start = source.indexOf(`  ${method}<`);
        expect(start, method).toBeGreaterThan(-1);
        const sharedAt = source.indexOf(shared, start);
        const unscopedAt = source.indexOf(unscoped, start);
        expect(sharedAt, `${method} has no shared branch`).toBeGreaterThan(start);
        expect(unscopedAt, `${method} lost its original send`).toBeGreaterThan(start);
        expect(sharedAt, `${method} sends unscoped before the shared branch`).toBeLessThan(unscopedAt);
      }
      // The unscoped sends appear once each: nothing else in the file sends through the server.
      expect(source.split('this.server?.').length - 1).toBe(3);
    });
  });

  describe('fork edits in upstream files', () => {
    // Each of these is a small edit in an upstream file that a merge can undo without a conflict.
    it.each([
      ['src/app.common.ts', 'tenantMiddleware('],
      ['src/app.module.ts', 'createSharedApi('],
      ['src/app.module.ts', 'sharedApi ? sharedApi.kyselyConfig : getKyselyConfig('],
      ['src/app.module.ts', 'sharedApi ? [] :'],
      ['src/main.ts', 'PU_SHARED_API'],
      ['src/repositories/config.repository.ts', 'copyRequestTenantToContext('],
      ['src/repositories/config.repository.ts', 'tenantQueuePrefix('],
      ['src/repositories/cron.repository.ts', 'isSharedApi()'],
      ['src/repositories/event.repository.ts', 'applySharedApiEventPolicy('],
      ['src/repositories/event.repository.ts', 'assertSharedApiEventAllowed('],
      ['src/repositories/job.repository.ts', "this.tenantQueues.get(currentTenant('a job queue'), queue)"],
      ['src/repositories/logging.repository.ts', 'peekTenant()'],
      ['src/repositories/pu-api.repository.ts', "currentTenant('the platform user sync')"],
      ['src/middleware/websocket.adapter.ts', 'isSharedApi() || isSharedWorker()'],
      ['src/cores/storage.core.ts', 'currentTenant('],
      ['src/utils/config.ts', 'getTenantConfig('],
      ['src/utils/file.ts', "containedFs.open(currentTenant('sending a file')"],
      ['src/utils/file.ts', 'containedFs.fdPath(handle.fd)'],
      ['src/middleware/file-upload.interceptor.ts', 'asRequestTenant(request, () => this.storeFile('],
      ['src/middleware/file-upload.interceptor.ts', 'asRequestTenant(request, () => this.storageRepository.unlink('],
      ['src/services/server.service.ts', 'tenantStorageInfo('],
      ['src/services/auth.service.ts', 'assertOwnRedirectUri('],
      ['src/services/hls.service.ts', 'perTenant('],
      ['src/services/search.service.ts', 'perTenant('],
      ['src/repositories/database.repository.ts', 'perTenant('],
      ['src/services/queue.service.ts', 'isSharedWorker()'],
      ['src/services/pixelunion-auth.service.ts', 'tenantSecrets()'],
      ['src/repositories/crypto.repository.ts', 'hashFile is not available on a shared API'],
      ['src/repositories/telemetry.repository.ts', 'views: metricViews(isSharedApi())'],
      ['src/dtos/env.dto.ts', 'PU_SHARED_API'],
      ['src/utils/database.ts', 'export const logKyselyEvent'],
      ['src/utils/database.ts', 'export const onPostgresNotice'],
      ['src/repositories/websocket.repository.ts', 'shared.clientSend('],
    ])('%s still has %s', (file, needle) => {
      expect(read(file)).toContain(needle);
    });

    it('never falls back to a process-wide config or media location on a shared API', () => {
      const config = read('src/utils/config.ts');
      const getConfig = config.slice(config.indexOf('export const getConfig'));
      expect(getConfig.indexOf('isSharedApi()')).toBeLessThan(getConfig.indexOf('!withCache || !config'));

      const core = read('src/cores/storage.core.ts');
      const setMediaLocation = core.slice(core.indexOf('static setMediaLocation'));
      expect(setMediaLocation.slice(0, 400)).toContain('isSharedApi()');
    });
  });

  describe('metrics', () => {
    it('has no tenant in a metric: nothing in the shared mode code records one', () => {
      const tenancy = walk(join(serverRoot, 'src/tenancy'));
      const users = tenancy.filter((file) => /TelemetryRepository|telemetryRepository|\.metrics?\b/.test(read(file)));
      expect(users).toEqual([]);
      // The telemetry repository never learns which tenant a request is for: it only knows whether the
      // process is shared, to keep the host of a request off the metric labels.
      const telemetry = read('src/repositories/telemetry.repository.ts');
      expect(telemetry).not.toMatch(/currentTenant|peekTenant|requestTenant|tenant-context|runAsTenant/);
      expect(telemetry).toContain('createDenyListAttributesProcessor(TENANT_NAMING_ATTRIBUTES)');
    });
  });
});
