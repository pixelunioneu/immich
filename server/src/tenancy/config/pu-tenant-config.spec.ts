import { fillTenantPlaceholders, tenantConfigPartial } from 'src/tenancy/config/tenant-config.js';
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

describe('tenant placeholders', () => {
  const secrets = {
    get: (name: string, secret: string) =>
      secret === 'oauth-client-secret'
        ? Promise.resolve(`secret-of-${name}`)
        : Promise.reject(new Error(`no secret ${secret}`)),
  };

  it('fills the tenant name and the tenant secret into the oauth section', async () => {
    const partial = {
      oauth: {
        enabled: true,
        issuerUrl: 'https://idp.example/realms/{tenant}',
        clientId: '{tenant}-photos',
        clientSecret: '{secret:oauth-client-secret}',
        scope: 'openid email profile',
      },
    };
    await fillTenantPlaceholders(partial, tenant('alpha', { quotaGb: 1, idp: true }), secrets);
    expect(partial.oauth).toEqual({
      enabled: true,
      issuerUrl: 'https://idp.example/realms/alpha',
      clientId: 'alpha-photos',
      clientSecret: 'secret-of-alpha',
      scope: 'openid email profile',
    });
  });

  it('gives two tenants different values from the same template', async () => {
    const template = { oauth: { clientSecret: '{secret:oauth-client-secret}', issuerUrl: 'https://idp/{tenant}' } };
    const alpha = structuredClone(template);
    const beta = structuredClone(template);
    await fillTenantPlaceholders(alpha, tenant('alpha', { quotaGb: 1, idp: true }), secrets);
    await fillTenantPlaceholders(beta, tenant('beta', { quotaGb: 1, idp: true }), secrets);
    expect(alpha.oauth).toEqual({ clientSecret: 'secret-of-alpha', issuerUrl: 'https://idp/alpha' });
    expect(beta.oauth).toEqual({ clientSecret: 'secret-of-beta', issuerUrl: 'https://idp/beta' });
  });

  it('fails when a secret is not there, instead of leaving the placeholder or an empty value', async () => {
    const partial = { oauth: { clientSecret: '{secret:missing}' } };
    await expect(fillTenantPlaceholders(partial, tenant('alpha', { quotaGb: 1, idp: true }), secrets)).rejects.toThrow(
      'no secret missing',
    );
  });

  it('touches nothing outside the oauth section', async () => {
    const partial = {
      storageTemplate: { template: '{{y}}/{tenant}/{{filename}}' },
      notifications: { smtp: { transport: { password: '{secret:oauth-client-secret}' } } },
    };
    const before = structuredClone(partial);
    await fillTenantPlaceholders(partial, tenant('alpha', { quotaGb: 1, idp: true }), secrets);
    expect(partial).toEqual(before);
  });

  it('does nothing without an oauth section', async () => {
    await expect(
      fillTenantPlaceholders({}, tenant('alpha', { quotaGb: 1, idp: true }), secrets),
    ).resolves.toBeUndefined();
    await expect(
      fillTenantPlaceholders(null, tenant('alpha', { quotaGb: 1, idp: true }), secrets),
    ).resolves.toBeUndefined();
  });
});
