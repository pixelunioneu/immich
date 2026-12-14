import { vi } from 'vitest';
import { defaults } from 'src/dtos/config.dto.js';
import { ServerService } from 'src/services/server.service.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

// PixelUnion: getStorage reports against the server-wide upload quota when one is configured.
describe(`${ServerService.name} (PixelUnion upload quota)`, () => {
  let sut: ServerService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(ServerService));
  });

  describe('getStorage', () => {
    it('should return configured server-wide quota when config file quota is set', async () => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'immich-config.json' }));
      vi.spyOn(sut, 'getConfig').mockResolvedValue({
        ...defaults,
        server: {
          ...defaults.server,
          uploadQuotaGb: 1,
        },
      });
      mocks.user.getQuotaUsage.mockResolvedValue(400_000_000);

      await expect(sut.getStorage()).resolves.toEqual({
        diskAvailable: '642.5 MiB',
        diskAvailableRaw: 673_741_824,
        diskSize: '1.0 GiB',
        diskSizeRaw: 1_073_741_824,
        diskUsagePercentage: 37.25,
        diskUse: '381.5 MiB',
        diskUseRaw: 400_000_000,
      });

      expect(mocks.user.getQuotaUsage).toHaveBeenCalled();
      expect(mocks.storage.checkDiskUsage).not.toHaveBeenCalled();
    });

    it('should fall back to disk usage when config file quota is not set', async () => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'immich-config.json' }));
      vi.spyOn(sut, 'getConfig').mockResolvedValue(defaults);
      mocks.storage.checkDiskUsage.mockResolvedValue({ free: 200, available: 300, total: 500 });

      await expect(sut.getStorage()).resolves.toEqual({
        diskAvailable: '300 B',
        diskAvailableRaw: 300,
        diskSize: '500 B',
        diskSizeRaw: 500,
        diskUsagePercentage: 60,
        diskUse: '300 B',
        diskUseRaw: 300,
      });

      expect(mocks.storage.checkDiskUsage).toHaveBeenCalledWith(expect.stringContaining('/data/library'));
    });
  });

  describe('getStorage on a shared API', () => {
    beforeEach(() => {
      vi.stubEnv('PU_SHARED_API', 'true');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('answers from the tenant quota, with or without a config file, and never reads the volume', async () => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ configFile: undefined }));
      vi.spyOn(sut, 'getConfig').mockResolvedValue({ ...defaults, server: { ...defaults.server, uploadQuotaGb: 1 } });
      mocks.user.getQuotaUsage.mockResolvedValue(400_000_000);

      await expect(sut.getStorage()).resolves.toMatchObject({
        diskSizeRaw: 1_073_741_824,
        diskUseRaw: 400_000_000,
        diskUsagePercentage: 37.25,
      });
      expect(mocks.storage.checkDiskUsage).not.toHaveBeenCalled();
    });

    it('gives a tenant without a quota its own usage and no volume totals', async () => {
      mocks.config.getEnv.mockReturnValue(mockEnvData({ configFile: 'immich-config.json' }));
      vi.spyOn(sut, 'getConfig').mockResolvedValue(defaults);
      mocks.user.getQuotaUsage.mockResolvedValue(1234);
      mocks.storage.checkDiskUsage.mockResolvedValue({ free: 200, available: 300, total: 500 });

      await expect(sut.getStorage()).resolves.toMatchObject({
        diskSizeRaw: 0,
        diskAvailableRaw: 0,
        diskUseRaw: 1234,
        diskUsagePercentage: 0,
      });
      expect(mocks.storage.checkDiskUsage).not.toHaveBeenCalled();
    });
  });

  // PixelUnion: FUTO Backups is not part of this server; upstream's config switch must not turn it on.
  describe('getFeatures', () => {
    it('should report backups as disabled even when backup.beta is set', async () => {
      mocks.systemMetadata.get.mockResolvedValue({ backup: { beta: true } });

      await expect(sut.getFeatures()).resolves.toMatchObject({ backups: false });
    });
  });
});
