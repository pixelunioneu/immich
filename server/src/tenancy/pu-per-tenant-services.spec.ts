import { afterEach, describe, expect, it, vi } from 'vitest';
import { StorageCore } from 'src/cores/storage.core.js';
import { clearEnvCache } from 'src/repositories/config.repository.js';
import { HlsService } from 'src/services/hls.service.js';
import { runAsTenant } from 'src/tenancy/tenant-context.js';
import type { Tenant } from 'src/tenancy/tenant.js';
import { newTestService } from 'test/utils.js';

const alpha = { name: 'alpha' } as Tenant;
const beta = { name: 'beta' } as Tenant;
const SESSION_ID = '0f3f8a5e-58c1-4b6e-8d3e-6a2f0c1d9b77';

type Waiting = { wait(key: string): Promise<{ error?: string }> };
const settled = async (promise: Promise<unknown>) => {
  let done = false;
  void promise
    .catch(() => {})
    .then(() => {
      done = true;
    });
  await new Promise((resolve) => setImmediate(resolve));
  return done;
};

const shared = () => {
  for (const [key, value] of Object.entries({
    PU_SHARED_API: 'true',
    PU_SHARED_MAX_ACTIVE_TENANTS: '8',
    PU_SHARED_BASE_DOMAIN: 'shared.test',
    PU_SHARED_TENANT_FILE: '/nonexistent/tenants.json',
    PU_SHARED_CELL: 'cell1',
    PU_SHARED_MEDIA_ROOT_TEMPLATE: '/nonexistent/{tenant}',
    IMMICH_CONFIG_FILE: '/nonexistent/config.yaml',
    IMMICH_WORKERS_INCLUDE: 'api',
  })) {
    vi.stubEnv(key, value);
  }
  clearEnvCache();
  // The test helper sets a process-wide media location, which a shared API refuses.
  vi.spyOn(StorageCore, 'setMediaLocation').mockImplementation(() => {});
};

/**
The services whose fields are per tenant on a shared API, driven the way a hostile worker
would: a result that names a session id of another tenant.
*/
describe('per-tenant state of services on a shared API', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    clearEnvCache();
  });

  it('does not let an HLS result for one tenant complete the same session id of another', async () => {
    shared();
    const { sut } = newTestService(HlsService);
    const pendingSessions = (sut as unknown as { pendingSessions: Waiting }).pendingSessions;
    const pendingSegments = (sut as unknown as { pendingSegments: Waiting }).pendingSegments;

    const alphaSession = runAsTenant(alpha, () => pendingSessions.wait(SESSION_ID));
    const alphaSegment = runAsTenant(alpha, () => pendingSegments.wait(`${SESSION_ID}:0:0`));
    alphaSegment.catch(() => {});

    // A worker of beta answers for the session id that is alpha's.
    runAsTenant(beta, () => sut.onSessionResult({ sessionId: SESSION_ID }));
    runAsTenant(beta, () => sut.onSegmentResult({ sessionId: SESSION_ID, variantIndex: 0, segmentIndex: 0 }));
    runAsTenant(beta, () => sut.onSessionEnd({ sessionId: SESSION_ID }));
    expect(await settled(alphaSession)).toBe(false);
    expect(await settled(alphaSegment)).toBe(false);

    // The same answers from alpha's own worker do arrive.
    runAsTenant(alpha, () => sut.onSessionResult({ sessionId: SESSION_ID }));
    runAsTenant(alpha, () => sut.onSegmentResult({ sessionId: SESSION_ID, variantIndex: 0, segmentIndex: 0 }));
    expect(await settled(alphaSession)).toBe(true);
    expect(await settled(alphaSegment)).toBe(true);
  });

  it('refuses an HLS result that arrives without a tenant', () => {
    shared();
    const { sut } = newTestService(HlsService);
    expect(() => sut.onSessionResult({ sessionId: SESSION_ID })).toThrow('No tenant in context');
  });

  it('keeps one set of sessions for the process outside shared mode', async () => {
    const { sut } = newTestService(HlsService);
    const pendingSessions = (sut as unknown as { pendingSessions: Waiting }).pendingSessions;
    const waiting = pendingSessions.wait(SESSION_ID);
    sut.onSessionResult({ sessionId: SESSION_ID });
    expect(await settled(waiting)).toBe(true);
  });
});
