import { afterEach, describe, expect, it, vi } from 'vitest';
import { perTenant } from 'src/tenancy/per-tenant.js';
import { NoTenantContextError, runAsTenant } from 'src/tenancy/tenant-context.js';
import type { Tenant } from 'src/tenancy/tenant.js';

const tenant = (name: string) => ({ name }) as Tenant;
const alpha = tenant('alpha');
const beta = tenant('beta');
const shared = () => vi.stubEnv('PU_SHARED_API', 'true');

class Counter {
  #count = 0;
  label = 'none';

  increment() {
    return ++this.#count;
  }

  get count() {
    return this.#count;
  }
}

describe('perTenant', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('outside shared mode', () => {
    it('is the plain instance', () => {
      const map = new Map<string, number>();
      expect(perTenant(() => map)).toBe(map);
    });

    it('is one instance for everyone when lazy', () => {
      const state = perTenant(() => ({ value: 1 }), { lazy: true });
      state.value = 5;
      expect(state.value).toBe(5);
      expect(Object.keys(state)).toEqual(['value']);
    });
  });

  describe('in shared mode', () => {
    it('keeps one instance per tenant', () => {
      shared();
      const map = perTenant(() => new Map<string, string>(), { max: 10 });

      runAsTenant(alpha, () => map.set('key', 'of alpha'));
      runAsTenant(beta, () => map.set('key', 'of beta'));

      expect(runAsTenant(alpha, () => map.get('key'))).toBe('of alpha');
      expect(runAsTenant(beta, () => map.get('key'))).toBe('of beta');
      expect(runAsTenant(beta, () => Object.fromEntries(map))).toEqual({ key: 'of beta' });
      expect(runAsTenant(alpha, () => map.size)).toBe(1);
    });

    it('throws without a tenant in context, for reads and writes', () => {
      shared();
      const map = perTenant(() => new Map<string, string>(), { max: 10, what: 'the test map' });
      expect(() => map.get('key')).toThrow(NoTenantContextError);
      expect(() => map.set('key', 'value')).toThrow(NoTenantContextError);
      expect(() => map.size).toThrow(NoTenantContextError);
      expect(() => 'key' in map).toThrow(NoTenantContextError);

      const record = perTenant(() => ({ value: 1 }), { max: 10 });
      expect(() => {
        record.value = 2;
      }).toThrow(NoTenantContextError);
    });

    it('works for classes with private fields, getters and plain properties', () => {
      shared();
      const counter = perTenant(() => new Counter(), { max: 10 });

      runAsTenant(alpha, () => {
        counter.increment();
        counter.increment();
        counter.label = 'alpha';
      });
      runAsTenant(beta, () => counter.increment());

      expect(runAsTenant(alpha, () => [counter.count, counter.label])).toEqual([2, 'alpha']);
      expect(runAsTenant(beta, () => [counter.count, counter.label])).toEqual([1, 'none']);
    });

    it('keeps tenants apart when their work interleaves', async () => {
      shared();
      const map = perTenant(() => new Map<string, number>(), { max: 10 });
      const work = (who: Tenant, value: number) =>
        runAsTenant(who, async () => {
          for (let index = 0; index < 50; index++) {
            map.set('value', value);
            await new Promise((resolve) => setImmediate(resolve));
            expect(map.get('value')).toBe(value);
          }
        });
      await Promise.all([work(alpha, 1), work(beta, 2), work(alpha, 1), work(beta, 2)]);
    });

    it('forgets the least recently used tenant beyond the maximum', () => {
      shared();
      const map = perTenant(() => new Map<string, string>(), { max: 2 });
      runAsTenant(alpha, () => map.set('key', 'alpha'));
      runAsTenant(beta, () => map.set('key', 'beta'));
      runAsTenant(alpha, () => map.get('key'));
      runAsTenant(tenant('gamma'), () => map.set('key', 'gamma'));

      expect(runAsTenant(alpha, () => map.get('key'))).toBe('alpha');
      expect(runAsTenant(tenant('gamma'), () => map.get('key'))).toBe('gamma');
      // beta was the least recently used; it starts again, it does not get another tenant's state
      expect(runAsTenant(beta, () => map.get('key'))).toBeUndefined();
    });

    it('decides per use when lazy, so state made before the settings were known is still split', () => {
      const record = perTenant(() => ({ value: 1 }), { lazy: true, max: 10 });
      record.value = 7;
      shared();
      runAsTenant(alpha, () => {
        expect(record.value).toBe(1);
        record.value = 2;
      });
      expect(runAsTenant(beta, () => record.value)).toBe(1);
      expect(runAsTenant(alpha, () => record.value)).toBe(2);
      expect(() => record.value).toThrow(NoTenantContextError);
    });
  });
});
