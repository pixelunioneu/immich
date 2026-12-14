import { ServerStorageResponseDto } from 'src/dtos/server.dto.js';
import { HumanReadableSize, asHumanReadable } from 'src/utils/bytes.js';

/**
PixelUnion: the answer to `GET /api/server/storage` on a shared API.

Every tenant of a cell sits on the same volume, so the size, use and free space of that volume
describe the cell and not the tenant, and are not for a tenant to see. The answer comes from
the tenant's quota instead.

A tenant without a quota gets its own usage and a size of zero. The web client leaves a size of
zero out of its warnings, and the response keeps the shape that every client reads. In practice
the clients read the quota of the user first and only come here for a user without one.
*/
export const tenantStorageInfo = (quotaGb: number | null, usedBytes: number): ServerStorageResponseDto => {
  const total = quotaGb === null ? 0 : quotaGb * HumanReadableSize.GiB;
  const info = new ServerStorageResponseDto();
  info.diskSize = asHumanReadable(total);
  info.diskUse = asHumanReadable(usedBytes);
  info.diskAvailable = asHumanReadable(Math.max(total - usedBytes, 0));
  info.diskSizeRaw = total;
  info.diskUseRaw = usedBytes;
  info.diskAvailableRaw = Math.max(total - usedBytes, 0);
  info.diskUsagePercentage = total > 0 ? Number(((usedBytes / total) * 100).toFixed(2)) : 0;
  return info;
};
