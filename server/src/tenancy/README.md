# Shared mode: one API process for many tenants

PixelUnion fork only. Off by default: without the flags below the server is the single-tenant
server it always was, and nothing in this folder runs.

## What it is

Normally every tenant has its own API process and its own worker process. In shared mode one
API process serves many tenants. Each tenant still has its own database, its own directory of
files and its own worker. The API process has no tenant of its own: every request, socket and
event is handled for exactly one tenant, found as described below, and everything the request
touches (database, files, config, queues, socket rooms) is chosen from that tenant.

Two flags:

| flag | process | meaning |
|---|---|---|
| `PU_SHARED_API` | the shared API | no tenant of its own; needs `IMMICH_WORKERS_INCLUDE=api` |
| `PU_SHARED_WORKER` | a tenant's worker next to a shared API | still one tenant (`PU_TENANT_NAME`); only its queue prefix and the way it reaches the API change |

A worker is treated as untrusted by the shared API. It can only speak for its own tenant.

## Rules the code follows

1. Fail closed. There is no default tenant, no fallback database and no fallback path. Code that
   needs a tenant and has none throws (`currentTenant()`).
2. Every database pool checks which database and role it is connected as before it is used.
3. Every file is reached by walking from the tenant's directory without following a symbolic link.
4. A message from a worker is believed about nothing; its tenant is the channel it arrived on.
5. Metrics never carry the tenant as a label, and the host of a request is kept off them. Log lines carry it (`tenant=<name>`), and so do the
   trace span and the error report of a request (`pu.tenant`).

## How a request finds its tenant

`tenant.middleware.ts` runs before anything else. The tenant is the one label in front of
`PU_SHARED_BASE_DOMAIN` in the raw `Host` header (never a forwarded-host header). A request with
more than one `Host` header, or a port above 65535 in it, has no tenant (404): Node keeps the first
of two `Host` headers, and whatever sits in front may have read the other. The name is
looked up in the tenant directory and the tenant is activated (`tenant-registry.ts`): its
record must have a serving status, be on this cell and on this server version, its directory must be there,
and the activation checks must pass (database identity, storage markers, schema, media
location, config and secrets). A tenant that is refused gets 404, 421 or 503 with a body that
does not say why. `/api/server/ping` is answered before any of this, for health probes.

The log says why (`refusal-log.ts`): a 404 or 421 at debug, a 5xx as a warning with the reason and
its cause, once a minute per tenant and reason, with a count of what was left out.

The media root is activated by its real path, which has to be the expected path: a symbolic
link at the root, or at the tenant or cell directory on the way to it, leads to a refusal (503)
and never to another tenant's files. The fixed front of `PU_SHARED_MEDIA_ROOT_TEMPLATE` (the
directory before the first `{`) belongs to the operator and may itself be a link.

A tenant that stops being served here (removed, not serving, another cell, another version) loses
its open sockets. The registry reports every such refusal (`onRefused`), and the shared API closes
that tenant's sockets on it. Every 5 seconds it also asks the registry about each tenant that has
an open socket, so a tenant with a socket and no requests is found as well. There is no message
between replicas for this: every replica checks its own sockets against the same directory, so a
socket outlives its tenant's eligibility by about 5 seconds plus a directory read. A directory
that cannot answer refuses requests but does not close sockets.

Every response, refusals, the probe, 304s and static web assets included, carries `Vary: Host`
(appended to what is there, so compression's `Accept-Encoding` stays, also when a route passes
`Vary` to `writeHead`). The socket.io (engine.io) handshake and polling responses carry it too,
set through the engine's `headers` event in `websocket.adapter.ts`. A successful API response
(path under `/api/`, 2xx but not 204/206) to a request that carries credentials (an
`Authorization`, cookie, API key, session or share header, or the same in the query) gets
`Cache-Control: private, no-cache` unless the route set its own: a shared cache must not store it,
a browser may store it but must revalidate, so `ETag` and 304 keep working. Thumbnails and originals
keep their `private, max-age=...`. 304 responses and static web assets (immutable `/_app/` files,
the favicon, the service worker) never get a `Cache-Control` from here. A shared cache in front of
the API therefore cannot give one tenant's answer to another. This is in `response-headers.ts`,
mounted by the tenant middleware, when the response head is written.

The tenant is pinned on the request and put in the async context. `runAsTenant(tenant, fn)` and
`currentTenant()` in `tenant-context.ts` are the only two ways in and out. Work that does not
start from an HTTP request names its tenant explicitly: the socket handshake (from its `Host`
header), events from a worker (from the channel), activation checks.

## The parts

| part | files | what it does |
|---|---|---|
| settings | `shared-settings.ts`, `shared-mode.ts` | parse and validate `PU_SHARED_*`; anything ambiguous stops start-up |
| tenants | `tenant.ts`, `tenant-directory.ts`, `tenant-registry.ts` | the tenant record, the directory on Valkey it is read from, activation, refusals |
| database | `database/` | one Kysely object that hands each query the pool of the tenant in context; a pool per tenant, connected as the tenant's role, checked, closed when idle |
| storage | `storage/` | stored paths (`/data/...`) are turned into file access inside the tenant's directory; see `contained-fs.ts` for the symbolic link rules |
| config | `config/` | a tenant's system config is the template file (`IMMICH_CONFIG_FILE`) with the tenant's record laid over it; in the `oauth` section `{tenant}` and `{secret:<name>}` are filled in per tenant |
| secrets | `secrets/` | per-tenant secrets by tenant and name through an interface; the file-backed store reads `<PU_SHARED_SECRETS_DIR>/<tenant>/<name>` |
| queues | `queue/` | BullMQ queues per tenant under `tenant:{<name>}:bull` on one connection |
| sockets and events | `events/` | rooms carry the tenant; two channels per tenant between the API and the tenant's worker, with allowlists for what may cross |
| boot and events | `event-policy.ts` | which start-up handlers run in a shared process, and which events it refuses |
| activation | `activation/` | read-only checks on a tenant's database before it is served |
| per-tenant state | `per-tenant.ts` | fields that were one per process become one per tenant |
| observability | `tenant-observability.ts` | the tenant on the trace span and the error report of a request |

## What a shared API does not do

- It does not migrate a tenant's database or rewrite stored paths. It refuses a tenant whose
  schema or media location is not what this build and configuration expect.
- It runs no jobs and no crons, and has no maintenance mode.
- It does not change its configuration or restart because of anything a tenant does: config
  updates, restarts and external libraries are refused.
- It does not serve files outside the media location (external libraries).
- It does not report the volume under the media roots: `GET /api/server/storage` answers from the
  tenant's quota. A tenant without a quota gets its own usage and a size of zero (no volume
  totals), which the web client leaves out of its warnings.
- It does not let an OAuth login name another tenant's host: `POST /api/oauth/authorize` answers
  400 for a `redirectUri` whose host is not the host of the requesting tenant. The mobile app's
  `app.immich:///oauth-callback` is still accepted.
- It does not take a message from a worker nested more than 32 levels deep, or one that makes a
  handler fail, without counting it as a rate-limited drop.

## Settings

| variable | default | meaning |
|---|---|---|
| `PU_SHARED_BASE_DOMAIN` | required | tenants are `<tenant>.<base domain>` |
| `PU_SHARED_DIRECTORY_PREFIX` | `directory` | the tenant directory's keys on Valkey; must differ from `PU_SHARED_KEY_PREFIX` |
| `PU_SHARED_DIRECTORY_MAX_STALE_SECONDS` | 600 | every tenant is refused once the directory's heartbeat is older |
| `PU_SHARED_DIRECTORY_USERNAME`, `PU_SHARED_DIRECTORY_PASSWORD` | the `REDIS_*` user | a Valkey user that may only read the directory; set both or neither, the process does not start with one of them |
| `PU_SHARED_SERVING_STATUSES` | `active,trialing,past_due` | record statuses that are served; any other is refused |
| `PU_SHARED_CELL` | required | the storage server this process serves; other tenants are refused |
| `IMMICH_CONFIG_FILE` | required | the config template |
| `DB_VECTOR_EXTENSION` | required | must be set explicitly in shared mode |
| `PU_SHARED_MEDIA_ROOT_TEMPLATE` | required | where a tenant's files are, with `{tenant}` as a whole path segment and optionally `{storageServer}`; any other `{...}` is an error |
| `PU_SHARED_MEDIA_LOCATION` | `/data` | the prefix stored paths carry |
| `PU_SHARED_DB_NAME_TEMPLATE` | `{tenant}` | database name of a tenant; a tenant whose name would pass 63 bytes (Postgres' limit) is refused (503) |
| `PU_SHARED_DB_ROLE_TEMPLATE` | `{tenant}` | role the connection runs as for a tenant; same 63 byte limit |
| `PU_SHARED_DB_POOL_SIZE` | 4 | connections per tenant |
| `PU_SHARED_DB_MAX_POOLS` | 256 | tenants with an open pool |
| `PU_SHARED_DB_MAX_CONNECTIONS` | 400 | connections of the whole process |
| `PU_SHARED_DB_CONNECTION_IDLE_SECONDS` | 30 | an idle connection is closed |
| `PU_SHARED_DB_POOL_IDLE_SECONDS` | 300 | an idle pool is closed |
| `PU_SHARED_SECRETS_DIR` | none | directory of the file-backed secret store |
| `PU_SHARED_KEY_PREFIX` | `tenant` | first part of every key and channel on the shared Valkey |
| `PU_SHARED_MAX_ACTIVE_TENANTS` | 1024 | tenants that keep their caches at once |

## The tenant directory

A controller outside this process keeps the directory on the Valkey that `REDIS_*` points at
(same database index):

- `{<prefix>}:tenants`: a hash with one field per tenant name. The value is the tenant's record
  as JSON: `{ "status": "active", "storageServer": "...", "version": "...", "quotaGb": null }`.
  `quotaGb` may be left out. A record without `storageServer` or `version` is refused as being
  on another cell or version.
- `{<prefix>}:heartbeat`: the time in epoch milliseconds the controller last knew the directory
  to be complete. It refreshes it well within `PU_SHARED_DIRECTORY_MAX_STALE_SECONDS`, and only while it
  is in sync with its source: a heartbeat says the records are current, not that the controller
  is alive.

The braces keep both keys in one hash slot, so the API reads them in one pipeline and the
controller can replace the whole hash with `RENAME`, also on a clustered Valkey.

The API reads a tenant's record and the heartbeat on every request, in one round trip, so a
change counts from the next request on. A shared API does not start while the heartbeat is
missing. It refuses every tenant (503) while Valkey does not answer, or while the heartbeat is
missing or too old, or more than 60 seconds ahead of this process's clock. A record that does not
parse is treated as unknown (404) and is logged once per tenant and value, not on every request.

## What has to be true around the process

The code keeps tenants apart inside the process. Four things outside it have to hold as well:

- The database login of the shared API can become each tenant's role and nothing more, and a
  tenant's role can only use that tenant's database.
- The shared Valkey limits each worker to its own keys and channels (`tenant:{<name>}:*`).
  Without that, the prefix is a convention and not a boundary.
- Only the directory's controller can write the directory's keys. The shared API's directory
  user can only read them, and workers cannot reach them at all: a tenant that could write its
  own record could move itself to another cell or unsuspend itself.
- A shared API runs on Linux. Elsewhere the file access rules are checked but can be raced.
- Nobody but the operator can write to the media roots. The file access rules cover what the
  API does, not what is changed on the host itself.

## Tests

- Unit specs next to the code, named `pu-*.spec.ts`.
- `test/medium/specs/shared/`: one process, several tenants with colliding data (same user id,
  email, API key, album id, stored paths), real Postgres and Valkey.
- `test/medium/specs/shared/smoke.mjs`: the built server (`dist/main.js`) as a shared API with a real
  worker per tenant, and the memory and throughput measurements. Usage is at the top of the file.
- `src/pu-shared-invariants.spec.ts`: lists of where the rest of the server keeps state,
  touches files, reads the environment and sends events. It fails when an upstream merge adds
  one, so that it gets looked at.
