import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StorageFolder } from 'src/enum.js';
import { storageCheck } from 'src/tenancy/storage/storage-check.js';
import { TenantRefusedError } from 'src/tenancy/tenant-registry.js';
import type { Tenant } from 'src/tenancy/tenant.js';

/**
PixelUnion: a tenant whose storage is not mounted must not be served. An unmounted volume is an
empty directory, and the only thing that tells it from a fresh tenant's folder is the marker
file each storage folder has.
*/
const folders = Object.values(StorageFolder);

const listing = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listing(join(dir, entry.name)).map((name) => `${entry.name}/${name}`) : entry.name,
  );

describe('storage activation check', () => {
  let base: string;
  let root: string;
  let tenant: Tenant;

  const markers = (only: string[] = folders) => {
    for (const folder of only) {
      mkdirSync(join(root, folder), { recursive: true });
      writeFileSync(join(root, folder, '.immich'), '1');
    }
  };

  const reasonOf = async () => {
    try {
      await storageCheck.run(tenant);
    } catch (error) {
      return error instanceof TenantRefusedError ? `${error.status} ${error.reason}` : `other: ${String(error)}`;
    }
    return 'served';
  };

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'pu-storage-check-'));
    root = join(base, 'alpha');
    mkdirSync(root);
    tenant = { name: 'alpha', mediaRoot: root, mediaLocation: '/data' } as Tenant;
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('is called storage', () => {
    expect(storageCheck.name).toBe('storage');
  });

  it('serves a tenant with every marker', async () => {
    markers();
    expect(await reasonOf()).toBe('served');
  });

  it('refuses a root that is empty, as an unmounted volume is', async () => {
    expect(await reasonOf()).toMatch(/^503 storage_marker_missing/);
  });

  it.each(folders)('refuses a tenant without the marker of %s', async (missing) => {
    markers(folders.filter((folder) => folder !== missing));
    expect(await reasonOf()).toBe(`503 storage_marker_missing:${missing}`);
  });

  it('refuses a folder that exists without its marker', async () => {
    markers();
    rmSync(join(root, 'upload', '.immich'));
    expect(await reasonOf()).toBe('503 storage_marker_missing:upload');
  });

  it('refuses a marker that is a link, to anything', async () => {
    markers();
    rmSync(join(root, 'library', '.immich'));
    writeFileSync(join(base, 'elsewhere'), '1');
    symlinkSync(join(base, 'elsewhere'), join(root, 'library', '.immich'));
    expect(await reasonOf()).toBe('503 storage_marker_missing:library');
  });

  it('refuses a folder that is a link', async () => {
    markers();
    mkdirSync(join(base, 'other', 'thumbs'), { recursive: true });
    writeFileSync(join(base, 'other', 'thumbs', '.immich'), '1');
    rmSync(join(root, 'thumbs'), { recursive: true });
    symlinkSync(join(base, 'other', 'thumbs'), join(root, 'thumbs'));
    expect(await reasonOf()).toBe('503 storage_marker_missing:thumbs');
  });

  it('refuses a marker that is a directory', async () => {
    markers();
    rmSync(join(root, 'backups', '.immich'));
    mkdirSync(join(root, 'backups', '.immich'));
    expect(await reasonOf()).toBe('503 storage_marker_missing:backups');
  });

  it('refuses a root that is not there', async () => {
    rmSync(root, { recursive: true });
    expect(await reasonOf()).toBe('503 storage_root_unreachable');
  });

  it('never creates anything', async () => {
    markers(['upload']);
    const before = listing(root);
    await reasonOf();
    expect(listing(root)).toEqual(before);

    rmSync(root, { recursive: true });
    mkdirSync(root);
    await reasonOf();
    expect(listing(root)).toEqual([]);
  });
});
