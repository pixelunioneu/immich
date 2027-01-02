import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AssetFileType, AssetType, ChecksumAlgorithm } from 'src/enum.js';
import { probes } from 'src/repositories/database.repository.js';
import { compareMigrations, shippedMigrations } from 'src/tenancy/activation/tenant-activation.js';
import { runAsTenant } from 'src/tenancy/tenant-context.js';
import { TenantRegistry } from 'src/tenancy/tenant-registry.js';
import { seedUser, startSharedApi, type SharedHarness } from 'test/medium/specs/shared/harness.js';

const USER_ID = '3fe388e4-2078-44d7-b36c-39d9dee3a657';
const API_KEY = 'shared-activation-api-key';
const auth = { 'x-api-key': API_KEY };

/**
What a shared API checks in a tenant's database before it serves the tenant, and that it
changes nothing there while doing so.
*/
describe('shared API: activation checks on the tenant database', () => {
  let harness: SharedHarness;

  beforeAll(async () => {
    harness = await startSharedApi({
      tenants: ['alpha', 'beta', 'behind', 'ahead', 'moved', 'relative', 'closed', 'outsider', 'unread', 'unplaced'],
    });

    for (const tenant of Object.values(harness.tenants)) {
      await seedUser(tenant, {
        id: USER_ID,
        email: 'same@example.com',
        name: `user-of-${tenant.name}`,
        apiKey: API_KEY,
      });
    }

    const { behind, ahead, moved, relative } = harness.tenants;
    // One migration of this build not applied yet.
    await sql`DELETE FROM kysely_migrations WHERE name = (SELECT max(name) FROM kysely_migrations)`.execute(behind.db);
    // One migration this build does not know: the tenant is on a newer version.
    await sql`INSERT INTO kysely_migrations (name, timestamp) VALUES ('9999999999999-FromTheFuture', now()::text)`.execute(
      ahead.db,
    );
    // Stored paths carry another prefix than the one this process translates.
    await sql`INSERT INTO system_metadata (key, value) VALUES ('MediaLocation', '{"location":"/elsewhere"}')`.execute(
      moved.db,
    );
    // Nothing recorded, but the files that are there have paths from before the media location.
    const [{ id: assetId }] = await relative.db
      .insertInto('asset')
      .values({
        ownerId: USER_ID,
        type: AssetType.Image,
        originalPath: 'upload/library/a.jpg',
        originalFileName: 'a.jpg',
        checksum: Buffer.from('0123456789abcdef0123', 'utf8'),
        checksumAlgorithm: ChecksumAlgorithm.sha1File,
        fileCreatedAt: new Date(),
        fileModifiedAt: new Date(),
        localDateTime: new Date(),
      })
      .returning('id')
      .execute();
    await relative.db
      .insertInto('asset_file')
      .values({ assetId, type: AssetFileType.Thumbnail, path: 'upload/thumbs/a.webp' })
      .execute();

    // Rights that are missing: to connect to the database, to become the tenant role, and to read what is checked.
    const { closed, outsider, unread, unplaced } = harness.tenants;
    const { login } = harness.names;
    await sql`REVOKE CONNECT ON DATABASE ${sql.id(closed.database)} FROM ${sql.id(login)}`.execute(closed.db);
    await sql`REVOKE ${sql.id(outsider.role)} FROM ${sql.id(login)}`.execute(outsider.db);
    await sql`REVOKE ALL ON kysely_migrations FROM ${sql.id(unread.role)}`.execute(unread.db);
    await sql`REVOKE ALL ON system_metadata FROM ${sql.id(unplaced.role)}`.execute(unplaced.db);
  }, 180_000);

  afterAll(async () => {
    await harness?.close();
  });

  const getMe = (tenant: string) =>
    harness.request({ host: `${tenant}.shared.test`, path: '/api/users/me', headers: auth });

  it('knows the migrations of this build', async () => {
    const shipped = await shippedMigrations();
    expect(shipped.length).toBeGreaterThan(50);
    expect(shipped.every((name) => /^\d+-[\w.]+$/.test(name))).toBe(true);
    expect(compareMigrations(['a', 'b'], ['a', 'b'])).toEqual({ missing: [], unknown: [] });
    expect(compareMigrations(['a', 'b'], ['a', 'c'])).toEqual({ missing: ['b'], unknown: ['c'] });
  });

  it.each(['alpha', 'beta'])('serves %s, whose database is as this build expects', async (name) => {
    const { status, json } = await getMe(name);
    expect(status).toBe(200);
    expect(json).toMatchObject({ name: `user-of-${name}` });
  });

  it.each([
    ['a migration of this build is not applied', 'behind'],
    ['a migration is applied that this build does not know', 'ahead'],
    ['the recorded media location is another one', 'moved'],
    ['stored paths do not carry the media location', 'relative'],
    ['the login may not connect to its database', 'closed'],
    ['the login is not a member of its role', 'outsider'],
    ['its role may not read the applied migrations', 'unread'],
    ['its role may not read the system metadata', 'unplaced'],
  ])('refuses a tenant when %s', async (_reason, name) => {
    const { status, json, text } = await getMe(name);
    expect(status).toBe(503);
    expect(json).toEqual({ message: 'Service Unavailable', statusCode: 503 });
    expect(text).not.toContain('user-of-');
  });

  it.each([
    ['closed', 'check_failed:database'],
    ['outsider', 'check_failed:database'],
    ['unread', 'check_failed:schema'],
    ['unplaced', 'check_failed:media-location'],
  ])('refuses %s in the check that first needs the missing right', async (name, reason) => {
    await expect(harness.app.get(TenantRegistry).resolve(name)).rejects.toMatchObject({ status: 503, reason });
  });

  it('serves a tenant once the login may connect to its database again, without a restart', async () => {
    const { closed } = harness.tenants;
    await expect(getMe('closed')).resolves.toMatchObject({ status: 503 });

    await sql`GRANT CONNECT ON DATABASE ${sql.id(closed.database)} TO ${sql.id(harness.names.login)}`.execute(
      closed.db,
    );
    // A refusal is remembered for a moment; then the tenant is checked again from scratch.
    await new Promise((resolve) => setTimeout(resolve, 2200));

    const { status, json } = await getMe('closed');
    expect(status).toBe(200);
    expect(json).toMatchObject({ name: 'user-of-closed' });
  }, 30_000);

  it('changes nothing in a database it refuses', async () => {
    const { behind, moved } = harness.tenants;
    await getMe('behind');
    await getMe('moved');

    const shipped = await shippedMigrations();
    const { rows: applied } = await sql<{ count: string }>`SELECT count(*) AS count FROM kysely_migrations`.execute(
      behind.db,
    );
    expect(Number(applied[0].count)).toBe(shipped.length - 1);

    const { rows } = await sql<{
      value: unknown;
    }>`SELECT value FROM system_metadata WHERE key = 'MediaLocation'`.execute(moved.db);
    expect(rows).toEqual([{ value: { location: '/elsewhere' } }]);
  });

  it('keeps the vector probe counts per tenant', async () => {
    const registry = harness.app.get(TenantRegistry);
    const alpha = await registry.resolve('alpha');
    const beta = await registry.resolve('beta');

    runAsTenant(alpha, () => {
      probes.clip_index = 7;
    });

    expect(runAsTenant(alpha, () => probes.clip_index)).toBe(7);
    expect(runAsTenant(beta, () => probes.clip_index)).toBe(1);
    expect(() => probes.clip_index).toThrow('No tenant in context');
  });
});
