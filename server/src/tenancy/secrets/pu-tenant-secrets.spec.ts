import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileTenantSecrets, TenantSecretError } from 'src/tenancy/secrets/tenant-secrets.js';

describe(FileTenantSecrets.name, () => {
  let directory: string;
  let now: number;
  let secrets: FileTenantSecrets;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'pu-secrets-'));
    for (const tenant of ['alpha', 'beta']) {
      mkdirSync(join(directory, tenant));
      writeFileSync(join(directory, tenant, 'token-key'), `key-of-${tenant}\n`);
    }
    writeFileSync(join(directory, 'alpha', 'empty'), '\n');
    writeFileSync(join(directory, 'top-level'), 'not a tenant secret');
    now = 1000;
    secrets = new FileTenantSecrets(directory, { ttlMs: 60_000, now: () => now });
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('gives each tenant its own value for the same name', async () => {
    await expect(secrets.get('alpha', 'token-key')).resolves.toBe('key-of-alpha');
    await expect(secrets.get('beta', 'token-key')).resolves.toBe('key-of-beta');
  });

  it.each([
    ['a missing secret', 'alpha', 'missing'],
    ['an empty secret', 'alpha', 'empty'],
    ['an unknown tenant', 'gamma', 'token-key'],
    ['a tenant name that climbs out', '..', 'top-level'],
    ['a tenant name with a slash', 'alpha/../beta', 'token-key'],
    ['a secret name that climbs out', 'alpha', '../beta/token-key'],
    ['a secret name with dots only', 'alpha', '..'],
    ['an absolute secret name', 'alpha', '/etc/hostname'],
    ['an empty secret name', 'alpha', ''],
  ])('refuses %s without a fallback', async (_title, tenant, name) => {
    await expect(secrets.get(tenant, name)).rejects.toBeInstanceOf(TenantSecretError);
  });

  it('says nothing about paths or values in the error', async () => {
    const error = await secrets.get('alpha', 'missing').catch((error: Error) => error);
    expect((error as Error).message).toBe('Secret "missing" is not available for this tenant');
    expect((error as Error).message).not.toContain(directory);
  });

  it('refuses everything without a directory', async () => {
    await expect(new FileTenantSecrets(null).get('alpha', 'token-key')).rejects.toBeInstanceOf(TenantSecretError);
  });

  it('reads a rotated secret again after the time to live', async () => {
    await secrets.get('alpha', 'token-key');
    writeFileSync(join(directory, 'alpha', 'token-key'), 'rotated');

    await expect(secrets.get('alpha', 'token-key')).resolves.toBe('key-of-alpha');
    now += 60_001;
    await expect(secrets.get('alpha', 'token-key')).resolves.toBe('rotated');
  });

  it('does not keep serving a secret that was removed', async () => {
    await secrets.get('alpha', 'token-key');
    rmSync(join(directory, 'alpha', 'token-key'));
    now += 60_001;
    await expect(secrets.get('alpha', 'token-key')).rejects.toBeInstanceOf(TenantSecretError);
    await expect(secrets.get('alpha', 'token-key')).rejects.toBeInstanceOf(TenantSecretError);
  });
});
