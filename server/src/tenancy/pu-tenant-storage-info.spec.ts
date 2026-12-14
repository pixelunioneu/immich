import { tenantStorageInfo } from 'src/tenancy/tenant-storage-info.js';

const GiB = 1024 ** 3;

describe('what a shared API says about a tenant storage', () => {
  it('answers from the quota of the tenant', () => {
    expect(tenantStorageInfo(1, 400_000_000)).toEqual({
      diskAvailable: '642.5 MiB',
      diskAvailableRaw: GiB - 400_000_000,
      diskSize: '1.0 GiB',
      diskSizeRaw: GiB,
      diskUsagePercentage: 37.25,
      diskUse: '381.5 MiB',
      diskUseRaw: 400_000_000,
    });
  });

  it('reports a tenant over its quota as full, with nothing available', () => {
    const info = tenantStorageInfo(1, 2 * GiB);
    expect(info.diskAvailableRaw).toBe(0);
    expect(info.diskUsagePercentage).toBe(200);
    expect(info.diskUseRaw).toBe(2 * GiB);
  });

  it('gives a tenant without a quota its own usage and no size of any volume', () => {
    expect(tenantStorageInfo(null, 5000)).toEqual({
      diskAvailable: '0 B',
      diskAvailableRaw: 0,
      diskSize: '0 B',
      diskSizeRaw: 0,
      diskUsagePercentage: 0,
      diskUse: '4.9 KiB',
      diskUseRaw: 5000,
    });
  });

  it('copes with a quota of zero and with no usage', () => {
    expect(tenantStorageInfo(0, 0).diskUsagePercentage).toBe(0);
    expect(tenantStorageInfo(0, 10).diskUsagePercentage).toBe(0);
    expect(tenantStorageInfo(null, 0).diskUseRaw).toBe(0);
  });
});
