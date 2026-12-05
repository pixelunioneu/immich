import { load as loadYaml } from 'js-yaml';
import { cloneDeep, set, unset } from 'lodash-es';
import { readFile } from 'node:fs/promises';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import { tenantSecrets, type TenantSecrets } from 'src/tenancy/secrets/tenant-secrets.js';
import { sharedApiSettings } from 'src/tenancy/shared-mode.js';
import { currentTenant } from 'src/tenancy/tenant-context.js';
import type { Tenant, TenantRecord } from 'src/tenancy/tenant.js';

/**
PixelUnion: the system config of a tenant on a shared API.

A single-tenant server reads one config file and keeps the result for the process. Here
every tenant has its own config, built from two things: a template file that is the same
for all of them, and the few values that differ, taken from the tenant's record. Nothing is
read from the tenant's database, and nothing a tenant does at runtime changes it.

In the `oauth` section of the template, and only there, two placeholders are filled in per
tenant: `{tenant}` anywhere in a string becomes the tenant's name, and a value that is exactly
`{secret:<name>}` becomes that tenant's secret of that name from the secret store. So the
template can say where a tenant signs in and with which client, without holding any tenant's
secret and without this process computing one.

The cache is keyed by tenant and holds nothing but that tenant's config. A build waits for
nothing but the tenant's own secrets, so a request never waits on, or inherits, a build
started by another tenant's request. An entry is rebuilt after a while so a rotated secret
is picked up.
*/

/** Turns a partial config into a complete, validated one. Supplied by `utils/config.ts`. */
export type FinishConfig = (partial: unknown) => SystemConfig;

type Template = { text: string; partial: unknown };
type Entry = { record: TenantRecord; template: Template; config: SystemConfig; builtAt: number };

const TEMPLATE_RECHECK_MS = 5000;
const ENTRY_MAX_AGE_MS = 5 * 60 * 1000;
const SECRET_REFERENCE = /^\{secret:([^{}]+)\}$/;
const TENANT_PLACEHOLDER = '{tenant}';

// The template is the same file for every tenant: process state, not tenant state.
let template: Template | undefined;
let templateCheckedAt = 0;
let templateLoading: Promise<Template> | undefined;

const configs = new Map<string, Entry>();

const loadTemplate = (): Promise<Template> => {
  if (template && Date.now() - templateCheckedAt < TEMPLATE_RECHECK_MS) {
    return Promise.resolve(template);
  }

  templateLoading ??= (async () => {
    try {
      const text = await readFile(sharedApiSettings().configTemplateFile, 'utf8');
      // Same text, same object: tenants only rebuild when the file really changed.
      if (!template || template.text !== text) {
        template = { text, partial: loadYaml(text) ?? {} };
      }
      templateCheckedAt = Date.now();
      return template;
    } finally {
      templateLoading = undefined;
    }
  })();

  return templateLoading;
};

/** The template with one tenant's values laid over it. */
export const tenantConfigPartial = (templatePartial: unknown, tenant: Tenant): unknown => {
  const partial = (cloneDeep(templatePartial) ?? {}) as Record<string, unknown>;

  set(partial, 'server.externalDomain', tenant.externalDomain);
  set(partial, 'server.uploadQuotaGb', tenant.record.quotaGb);

  if (!tenant.record.idp) {
    // Without the identity provider the tenant falls back to the defaults, which have it off.
    unset(partial, 'oauth');
  }

  return partial;
};

/**
Fills in the per-tenant placeholders of the `oauth` section, in place. A secret that is not
there is an error: a tenant is never given a config with a placeholder or an empty secret in it.
*/
export const fillTenantPlaceholders = async (
  partial: unknown,
  tenant: Tenant,
  secrets: Pick<TenantSecrets, 'get'>,
): Promise<void> => {
  const oauth = (partial as { oauth?: unknown } | null)?.oauth;
  if (!oauth || typeof oauth !== 'object') {
    return;
  }

  const section = oauth as Record<string, unknown>;
  for (const [key, value] of Object.entries(section)) {
    if (typeof value !== 'string') {
      continue;
    }
    const reference = SECRET_REFERENCE.exec(value);
    section[key] = reference
      ? await secrets.get(tenant.name, reference[1])
      : value.replaceAll(TENANT_PLACEHOLDER, () => tenant.name);
  }
};

/** The config of the tenant in context. Throws when there is none. */
export const getTenantConfig = async (finish: FinishConfig): Promise<SystemConfig> => {
  // Read before the first await and again after it: the answer must be for the tenant that asked.
  const tenant = currentTenant('the system config');
  const current = await loadTemplate();

  const existing = configs.get(tenant.name);
  const now = Date.now();
  if (
    existing &&
    existing.record === tenant.record &&
    existing.template === current &&
    now - existing.builtAt < ENTRY_MAX_AGE_MS
  ) {
    configs.delete(tenant.name);
    configs.set(tenant.name, existing);
    return existing.config;
  }

  const partial = tenantConfigPartial(current.partial, tenant);
  await fillTenantPlaceholders(partial, tenant, tenantSecrets());
  const config = finish(partial);
  configs.delete(tenant.name);
  configs.set(tenant.name, { record: tenant.record, template: current, config, builtAt: now });

  const { maxActiveTenants } = sharedApiSettings();
  while (configs.size > maxActiveTenants) {
    const oldest = configs.keys().next();
    if (oldest.done) {
      break;
    }
    configs.delete(oldest.value);
  }

  return config;
};

/**
The template on its own, with no tenant in it. For the settings that belong to the process
and are the same for everybody: the log level and the machine-learning endpoints.
*/
export const getTemplateConfig = async (finish: FinishConfig): Promise<SystemConfig> => {
  const current = await loadTemplate();
  return finish(cloneDeep(current.partial));
};

export const clearTenantConfigCache = () => {
  template = undefined;
  templateCheckedAt = 0;
  configs.clear();
};
