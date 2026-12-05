import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SystemConfigService } from 'src/services/system-config.service.js';
import { runAsTenant } from 'src/tenancy/tenant-context.js';
import { TenantRegistry } from 'src/tenancy/tenant-registry.js';
import { seedUser, startSharedApi, type SharedHarness } from 'test/medium/specs/shared/harness.js';

const USER_ID = '3fe388e4-2078-44d7-b36c-39d9dee3a657';
const API_KEY = 'shared-secrets-api-key';

const TEMPLATE = [
  'oauth:',
  '  enabled: true',
  '  issuerUrl: https://idp.example.test/realms/{tenant}',
  "  clientId: '{tenant}-photos'",
  "  clientSecret: '{secret:oauth-client-secret}'",
  '',
].join('\n');

/** One config template, one secret store: each tenant gets its own values and nobody else's. */
describe('shared API: per-tenant secrets in the config', () => {
  let harness: SharedHarness;
  let secretsDir: string;

  beforeAll(async () => {
    secretsDir = mkdtempSync(join(tmpdir(), 'pu-shared-secrets-'));
    for (const name of ['alpha', 'beta']) {
      mkdirSync(join(secretsDir, name));
      writeFileSync(join(secretsDir, name, 'oauth-client-secret'), `client-secret-of-${name}\n`);
    }

    harness = await startSharedApi({
      tenants: ['alpha', 'beta', 'nosecret'],
      records: { alpha: { idp: true }, beta: { idp: true }, nosecret: { idp: true } },
      configTemplate: TEMPLATE,
      env: { PU_SHARED_SECRETS_DIR: secretsDir },
    });
    for (const tenant of Object.values(harness.tenants)) {
      await seedUser(tenant, {
        id: USER_ID,
        email: 'same@example.com',
        name: `user-of-${tenant.name}`,
        apiKey: API_KEY,
      });
    }
  }, 180_000);

  afterAll(async () => {
    await harness?.close();
    rmSync(secretsDir, { recursive: true, force: true });
  });

  const oauthOf = async (name: string) => {
    const tenant = await harness.app.get(TenantRegistry).resolve(name);
    const config = await runAsTenant(tenant, () => harness.app.get(SystemConfigService).getAdminConfig());
    return config.oauth;
  };

  it('gives each tenant its own client, issuer and secret from the one template', async () => {
    const [alpha, beta] = await Promise.all([oauthOf('alpha'), oauthOf('beta')]);
    expect(alpha).toMatchObject({
      enabled: true,
      issuerUrl: 'https://idp.example.test/realms/alpha',
      clientId: 'alpha-photos',
      clientSecret: 'client-secret-of-alpha',
    });
    expect(beta).toMatchObject({
      enabled: true,
      issuerUrl: 'https://idp.example.test/realms/beta',
      clientId: 'beta-photos',
      clientSecret: 'client-secret-of-beta',
    });
  });

  it('keeps them apart when both are asked for at once, many times', async () => {
    const results = await Promise.all(
      Array.from({ length: 100 }, (_, index) => {
        const name = index % 2 === 0 ? 'alpha' : 'beta';
        return oauthOf(name).then((oauth) => [name, oauth.clientSecret]);
      }),
    );
    for (const [name, secret] of results) {
      expect(secret).toBe(`client-secret-of-${name}`);
    }
  });

  it('refuses a tenant whose secret is not there', async () => {
    const response = await harness.request({
      host: 'nosecret.shared.test',
      path: '/api/users/me',
      headers: { 'x-api-key': API_KEY },
    });
    expect(response.status).toBe(503);
    expect(response.json).toEqual({ message: 'Service Unavailable', statusCode: 503 });
  });

  it('does not hand the secret to a tenant user through the public config', async () => {
    const response = await harness.request({ host: 'alpha.shared.test', path: '/api/server/config' });
    expect(response.status).toBe(200);
    expect(response.text).not.toContain('client-secret-of-');
  });
});
