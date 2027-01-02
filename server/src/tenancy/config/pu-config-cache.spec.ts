import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearConfigCache, getConfig } from 'src/utils/config.js';

/**
The process-wide config cache of `src/utils/config.ts` is filled once and handed to every caller. A
shared API must never read or fill it: one tenant's config would then answer for another.
*/

const tenantConfig = vi.hoisted(() => ({ getTenantConfig: vi.fn() }));
const sharedMode = vi.hoisted(() => ({ shared: true }));

vi.mock('src/tenancy/config/tenant-config.js', () => ({
  getTenantConfig: tenantConfig.getTenantConfig,
  getTemplateConfig: vi.fn(),
}));
vi.mock('src/tenancy/shared-mode.js', () => ({
  isSharedApi: () => sharedMode.shared,
}));

const repos = {
  configRepo: { getEnv: () => ({}) } as any,
  metadataRepo: {} as any,
  logger: { debug: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() } as any,
};

describe('the process-wide config cache on a shared API', () => {
  beforeEach(() => {
    clearConfigCache();
    tenantConfig.getTenantConfig.mockReset();
    sharedMode.shared = true;
  });

  it('asks for the config of the tenant on every call, even when a cached one is allowed', async () => {
    tenantConfig.getTenantConfig.mockResolvedValueOnce({ tenant: 'alpha' }).mockResolvedValueOnce({ tenant: 'beta' });

    const first = await getConfig(repos, { withCache: true });
    const second = await getConfig(repos, { withCache: true });

    expect(tenantConfig.getTenantConfig).toHaveBeenCalledTimes(2);
    expect(first).toEqual({ tenant: 'alpha' });
    expect(second).toEqual({ tenant: 'beta' });
  });

  it('never fills the process-wide cache with a tenant config', async () => {
    tenantConfig.getTenantConfig.mockResolvedValue({ tenant: 'alpha' });
    await getConfig(repos, { withCache: true });

    sharedMode.shared = false;
    // With nothing cached the single-tenant path has to build its own config, which the stub repositories
    // cannot do: a rejection means it was not handed the tenant's.
    await expect(getConfig(repos, { withCache: true })).rejects.toBeDefined();
    expect(tenantConfig.getTenantConfig).toHaveBeenCalledTimes(1);
  });
});
