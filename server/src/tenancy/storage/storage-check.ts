import { constants } from 'node:fs';
import { stat } from 'node:fs/promises';
import { StorageFolder } from 'src/enum.js';
import { containedFs } from 'src/tenancy/storage/shared-contained-fs.js';
import { TenantRefusedError, type ActivationCheck } from 'src/tenancy/tenant-registry.js';

/**
PixelUnion: is the tenant's storage there? Part of activation, so asked once per tenant before
it is served.

A single-tenant server asks this at boot (`StorageService.onBootstrap`): every storage folder
has a `.immich` file, written when the folder was first used. A volume that is not mounted is
an empty directory, and an empty directory has none of them, so a missing marker refuses the
tenant instead of letting uploads land on the bare disk under the mount point.

Read-only. This never writes a marker: the worker of the tenant does, when it boots.
*/
export const storageCheck: ActivationCheck = {
  name: 'storage',
  async run(tenant) {
    try {
      // With the root pinned, it is asked for itself: where nothing is pinned, reaching it proves nothing.
      const stats = await containedFs.withDir(tenant, tenant.mediaLocation, {}, (dir) => stat(dir));
      if (!stats.isDirectory()) {
        throw new Error('not a directory');
      }
    } catch (error) {
      throw new TenantRefusedError(503, 'storage_root_unreachable', { cause: error });
    }

    for (const folder of Object.values(StorageFolder)) {
      try {
        const marker = await containedFs.open(
          tenant,
          containedFs.storedPath(tenant, [folder, '.immich']),
          constants.O_RDONLY,
        );
        await marker.close();
      } catch (error) {
        throw new TenantRefusedError(503, `storage_marker_missing:${folder}`, { cause: error });
      }
    }
  },
};
