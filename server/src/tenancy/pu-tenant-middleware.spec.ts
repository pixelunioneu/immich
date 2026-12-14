import type { Request, Response } from 'express';
import type { TenantRegistry } from 'src/tenancy/tenant-registry.js';
import { tenantMiddleware } from 'src/tenancy/tenant.middleware.js';

const run = (headers: Record<string, string>, rawHeaders: string[]) => {
  const resolve = vi.fn().mockRejectedValue(new Error('not reached'));
  const onRefused = vi.fn();
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  const next = vi.fn();
  const middleware = tenantMiddleware({
    baseDomain: 'example.test',
    registry: { resolve } as unknown as TenantRegistry,
    onRefused,
  });
  middleware(
    { method: 'GET', path: '/api/x', headers, rawHeaders } as unknown as Request,
    { status } as unknown as Response,
    next,
  );
  return { resolve, onRefused, status, next };
};

describe('tenant middleware', () => {
  it('refuses a request with two Host headers, whatever Node kept', () => {
    const { resolve, onRefused, status } = run({ host: 'alpha.example.test' }, [
      'Host',
      'alpha.example.test',
      'Accept',
      '*/*',
      'host',
      'beta.example.test',
    ]);
    expect(status).toHaveBeenCalledWith(404);
    expect(onRefused).toHaveBeenCalledWith({ tenant: null, status: 404, reason: 'no_tenant_in_host' });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('lets a request with one Host header through to the registry', () => {
    const { resolve, status } = run({ host: 'alpha.example.test' }, ['Host', 'alpha.example.test']);
    expect(status).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledWith('alpha');
  });
});
