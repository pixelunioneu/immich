import { trace } from '@opentelemetry/api';
import * as Sentry from '@sentry/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TENANT_ATTRIBUTE, withTenantAttributes } from 'src/tenancy/tenant-observability.js';

const tagNow = () => Sentry.getIsolationScope().getScopeData().tags[TENANT_ATTRIBUTE];

describe('withTenantAttributes', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await Sentry.close();
  });

  it('puts the tenant on the active span', () => {
    const setAttribute = vi.fn();
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue({ setAttribute } as any);

    expect(withTenantAttributes('alpha', () => 'done')).toBe('done');
    expect(setAttribute).toHaveBeenCalledWith(TENANT_ATTRIBUTE, 'alpha');
  });

  it('runs the work as it is when there is no span and no error reporting', () => {
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue(undefined as any);

    expect(withTenantAttributes('alpha', () => tagNow() ?? 'no tag')).toBe('no tag');
  });

  it('tags error reports in a scope of their own, which does not outlive the work', async () => {
    // Error reporting that is really on, sending nowhere.
    Sentry.init({
      dsn: 'https://public@reports.invalid/1',
      defaultIntegrations: false,
      transport: () => ({ send: () => Promise.resolve({}), flush: () => Promise.resolve(true) }),
    });

    const later = () => new Promise((resolve) => setTimeout(resolve, 5));
    const seen = await Promise.all(
      ['alpha', 'beta'].map((tenant) =>
        withTenantAttributes(tenant, async () => {
          await later();
          return tagNow();
        }),
      ),
    );

    expect(seen).toEqual(['alpha', 'beta']);
    expect(tagNow()).toBeUndefined();
  });
});
