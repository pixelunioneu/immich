import { isTenantName } from 'src/tenancy/shared-settings.js';

/** What the platform knows about a tenant. Where it comes from is the directory's business. */
export interface TenantRecord {
  name: string;
  /** Served only when it is one of the serving statuses (`PU_SHARED_SERVING_STATUSES`). */
  status: string;
  /** The storage server the tenant's files are on; a shared API serves exactly one. Missing: refused. */
  storageServer?: string;
  /** The server version the tenant's database has been migrated to. Missing: refused. */
  version?: string;
  /** Upload quota in GB, or null for none. */
  quotaGb: number | null;
}

/**
A tenant this process has agreed to serve: its record, plus everything derived from the
name. Deriving happens once, at activation, so no later code builds a database name or a
path from a string of its own.
*/
export interface Tenant {
  readonly name: string;
  readonly record: Readonly<TenantRecord>;
  readonly database: string;
  readonly role: string;
  /** Real path of the tenant's files on this host. */
  readonly mediaRoot: string;
  /** The prefix the tenant's stored paths carry. */
  readonly mediaLocation: string;
  /** Prefix of the tenant's keys and channels on the shared Valkey. */
  readonly keyPrefix: string;
  /** `https://<tenant>.<base domain>` */
  readonly externalDomain: string;
}

/**
A request's tenant is taken from the Host header and nothing else, matching how the ingress
routes it. Exactly one label in front of the base domain; `a.b.example.com` is not a tenant.
*/
export const tenantFromHost = (host: unknown, baseDomain: string): string | null => {
  if (typeof host !== 'string' || host.length === 0 || host.length > 255) {
    return null;
  }

  // Host is case-insensitive and may carry a port. Nothing else is tolerated: no
  // userinfo, no path, no IPv6 literal, no trailing dot.
  const match = /^([a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(host);
  if (!match) {
    return null;
  }

  if (match[2] !== undefined && Number(match[2]) > 65_535) {
    return null;
  }

  const hostname = match[1].toLowerCase();
  const suffix = `.${baseDomain.toLowerCase()}`;
  if (!hostname.endsWith(suffix)) {
    return null;
  }

  const name = hostname.slice(0, -suffix.length);
  return isTenantName(name) ? name : null;
};

/** False when the request carried more than one Host header: which one counts is then not agreed on. */
export const hasSingleHostHeader = (rawHeaders: readonly string[] | undefined): boolean => {
  let hosts = 0;
  for (let i = 0; i < (rawHeaders?.length ?? 0); i += 2) {
    if (rawHeaders![i].toLowerCase() === 'host') {
      hosts++;
    }
  }
  return hosts <= 1;
};
