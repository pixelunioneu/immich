import { tenantConfigPartial } from 'src/tenancy/config/tenant-config.js';
import type { Tenant } from 'src/tenancy/tenant.js';

const tenant = (name: string, record: { quotaGb: number | null; idp: boolean }) =>
  ({ name, externalDomain: `https://${name}.example.test`, record }) as unknown as Tenant;

const template = {
  server: { externalDomain: 'https://template.invalid', loginPageMessage: 'hello' },
  oauth: { enabled: true, clientId: 'client' },
};

describe('tenant config', () => {
  it('lays the tenant over the template', () => {
    expect(tenantConfigPartial(template, tenant('alpha', { quotaGb: 50, idp: true }))).toEqual({
      server: { externalDomain: 'https://alpha.example.test', loginPageMessage: 'hello', uploadQuotaGb: 50 },
      oauth: { enabled: true, clientId: 'client' },
    });
  });

  it('leaves the identity provider out for a tenant without one', () => {
    const partial = tenantConfigPartial(template, tenant('beta', { quotaGb: null, idp: false })) as any;
    expect(partial.oauth).toBeUndefined();
    expect(partial.server.uploadQuotaGb).toBeNull();
  });

  it('never changes the template', () => {
    const before = structuredClone(template);
    tenantConfigPartial(template, tenant('alpha', { quotaGb: 50, idp: false }));
    expect(template).toEqual(before);
  });

  it('works on an empty template', () => {
    expect(tenantConfigPartial(null, tenant('alpha', { quotaGb: 1, idp: true }))).toEqual({
      server: { externalDomain: 'https://alpha.example.test', uploadQuotaGb: 1 },
    });
  });
});
