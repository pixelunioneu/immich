import { ClsServiceManager } from 'nestjs-cls';
import {
  copyRequestTenantToContext,
  currentTenant,
  peekTenant,
  requestTenant,
  runAsTenant,
  setRequestTenant,
} from 'src/tenancy/tenant-context.js';
import type { Tenant } from 'src/tenancy/tenant.js';

const tenant = (name: string) => ({ name }) as Tenant;
const tick = (ms = 1) => new Promise((resolve) => setTimeout(resolve, ms));

const sample = (name: string, delay: number) =>
  runAsTenant(tenant(name), async () => {
    const seen: string[] = [];
    for (let index = 0; index < 5; index++) {
      await tick(delay);
      seen.push(currentTenant().name);
    }
    return seen;
  });

describe('tenant context', () => {
  it('has no tenant by default, and says so', () => {
    expect(peekTenant()).toBeUndefined();
    expect(() => currentTenant()).toThrow(/No tenant in context/);
  });

  it('gives the tenant to everything started inside runAsTenant', async () => {
    const seen = await runAsTenant(tenant('alpha'), async () => {
      await tick();
      return Promise.all([Promise.try(() => currentTenant().name), tick().then(() => currentTenant().name)]);
    });
    expect(seen).toEqual(['alpha', 'alpha']);
    expect(peekTenant()).toBeUndefined();
  });

  it('keeps interleaved tenants apart', async () => {
    const [alpha, beta] = await Promise.all([sample('alpha', 2), sample('beta', 3)]);
    expect(new Set(alpha)).toEqual(new Set(['alpha']));
    expect(new Set(beta)).toEqual(new Set(['beta']));
  });

  it('allows the same tenant again, and refuses another one', () => {
    runAsTenant(tenant('alpha'), () => {
      expect(runAsTenant(tenant('alpha'), () => currentTenant().name)).toBe('alpha');
      expect(() => runAsTenant(tenant('beta'), () => currentTenant().name)).toThrow(/switch tenant/);
      expect(currentTenant().name).toBe('alpha');
    });
  });

  it('keeps what was already in the context', () => {
    const cls = ClsServiceManager.getClsService();
    cls.run(() => {
      cls.set('other', 'value');
      runAsTenant(tenant('alpha'), () => {
        expect(cls.get('other')).toBe('value');
      });
      // The tenant does not leak out of runAsTenant into the surrounding context.
      expect(peekTenant()).toBeUndefined();
    });
  });

  it('a timer started inside a tenant context does not give its tenant to later code', async () => {
    let fromTimer: string | undefined;
    runAsTenant(tenant('alpha'), () => {
      setTimeout(() => (fromTimer = currentTenant().name), 1);
    });
    await tick(5);
    expect(fromTimer).toBe('alpha');
    expect(peekTenant()).toBeUndefined();
  });

  describe('on a request', () => {
    it('pins the tenant once', () => {
      const request = {};
      expect(() => requestTenant(request)).toThrow(/No tenant in context/);
      setRequestTenant(request, tenant('alpha'));
      expect(requestTenant(request).name).toBe('alpha');
      expect(() => setRequestTenant(request, tenant('beta'))).toThrow(/switch tenant/);
      expect(requestTenant(request).name).toBe('alpha');
      // Not something a body parser or a JSON dump would pick up.
      expect(Object.keys(request)).toEqual([]);
    });

    it('is copied into a context that was opened after the entry middleware', () => {
      const cls = ClsServiceManager.getClsService();
      const request = {};
      setRequestTenant(request, tenant('beta'));
      cls.run(() => {
        expect(peekTenant()).toBeUndefined();
        copyRequestTenantToContext(cls, request);
        expect(currentTenant().name).toBe('beta');
      });
    });

    it('copies nothing from a request without a tenant', () => {
      const cls = ClsServiceManager.getClsService();
      cls.run(() => {
        copyRequestTenantToContext(cls, {});
        expect(peekTenant()).toBeUndefined();
      });
    });
  });
});
