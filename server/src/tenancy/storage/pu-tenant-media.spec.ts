import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { THUMBNAIL_DECODING_TIER } from 'src/constants.js';
import { Colorspace, ImageFormat } from 'src/enum.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { membersOf, notOverridden } from 'src/tenancy/storage/pu-test-members.js';
import { TenantMediaRepository } from 'src/tenancy/storage/tenant-media.repository.js';
import { NoTenantContextError, runAsTenant } from 'src/tenancy/tenant-context.js';
import type { Tenant } from 'src/tenancy/tenant.js';
import type { GenerateThumbnailOptions } from 'src/types.js';

/**
PixelUnion: what the API does with images on a shared host is the profile image: read the
upload, write the thumbnail. Both go through the contained file access; everything else of the
media repository that takes a path belongs to a worker.
*/

const openDescriptors = () => readdirSync(process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd').length;
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const logger = { setContext: vi.fn() } as unknown as LoggingRepository;

const write = (root: string, relative: string, bytes: Buffer) => {
  mkdirSync(join(root, relative, '..'), { recursive: true });
  writeFileSync(join(root, relative), bytes);
};

const colour = (width: number, background: string) =>
  sharp({ create: { width, height: width, channels: 3, background } })
    .jpeg()
    .toBuffer();

const decodeOptions = { colorspace: Colorspace.P3, processInvalidImages: false };
const thumbnailOptions: GenerateThumbnailOptions = {
  colorspace: Colorspace.P3,
  format: ImageFormat.Jpeg,
  quality: 80,
  progressive: false,
  size: 32,
  processInvalidImages: false,
  decodingTier: THUMBNAIL_DECODING_TIER,
};

/** Methods that take a path and are only for a worker. */
const WORKER_ONLY_CALLS: Record<string, (repository: TenantMediaRepository) => Promise<unknown>> = {
  extract: (repository) => repository.extract('/data/upload/a.jpg'),
  writeExif: (repository) => repository.writeExif({}, '/data/upload/a.jpg'),
  copyTagGroup: (repository) => repository.copyTagGroup('XMP-GPano', '/data/upload/a.jpg', '/data/upload/b.jpg'),
  probe: (repository) => repository.probe('/data/upload/a.mp4'),
  probePackets: (repository) => repository.probePackets('/data/upload/a.mp4', 0),
  transcode: (repository) => repository.transcode('/data/upload/a.mp4', '/data/upload/b.mp4', {} as never),
  'getImageMetadata (path)': (repository) => repository.getImageMetadata('/data/upload/a.jpg'),
};

// Everything the repository can be asked, and why the ones it does not replace are fine.
const ALLOWED: Record<string, string> = {
  generateThumbhash: 'takes a decoded image, no path',
  edit: 'private helper, works on a sharp pipeline',
  getImageDecodingPipeline: 'private helper of decodeImage',
  getPipelineColorspace: 'private helper, no path',
  transform: 'private helper, works on a decoded image',
  raw: 'private helper, works on a decoded image',
  encoded: 'private helper of the decoding pipeline, which only decodeImage reaches',
  tag: 'private helper, works on a decoded image',
  configureFfmpegCall: 'private helper of transcode, which refuses',
  parseInt: 'private helper, no path',
  parseFloat: 'private helper, no path',
  parseOptionalInt: 'private helper, no path',
  parseEnum: 'private helper, no path',
  parseRational: 'private helper, no path',
  parseFrameRate: 'private helper, no path',
  getDar: 'private helper, no path',
  parseVideoProfile: 'private helper, no path',
  compareStreams: 'private helper, no path',
  cfrOutputFrames: 'private helper, no path',
};

describe('TenantMediaRepository', () => {
  let base: string;
  let alphaRoot: string;
  let betaRoot: string;
  let alpha: Tenant;
  let beta: Tenant;
  let repository: TenantMediaRepository;

  const asAlpha = <T>(fn: () => T) => runAsTenant(alpha, fn);
  const asBeta = <T>(fn: () => T) => runAsTenant(beta, fn);

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'pu-tenant-media-'));
    alphaRoot = join(base, 'alpha');
    betaRoot = join(base, 'beta');
    mkdirSync(join(alphaRoot, 'profile/user'), { recursive: true });
    mkdirSync(join(betaRoot, 'profile/user'), { recursive: true });
    alpha = { name: 'alpha', mediaRoot: alphaRoot, mediaLocation: '/data' } as Tenant;
    beta = { name: 'beta', mediaRoot: betaRoot, mediaLocation: '/data' } as Tenant;
    repository = new TenantMediaRepository(logger);
    write(alphaRoot, 'profile/user/in.jpg', await colour(64, '#ff0000'));
    write(betaRoot, 'profile/user/in.jpg', await colour(128, '#0000ff'));
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  describe('decodeImage', () => {
    it('reads the image of the tenant that asks, for the same stored path', async () => {
      const a = await asAlpha(() => repository.decodeImage('/data/profile/user/in.jpg', decodeOptions));
      const b = await asBeta(() => repository.decodeImage('/data/profile/user/in.jpg', decodeOptions));
      expect(a.info.width).toBe(64);
      expect(b.info.width).toBe(128);
    });

    it('still decodes bytes', async () => {
      const bitmap = await asAlpha(async () => repository.decodeImage(await colour(16, '#00ff00'), decodeOptions));
      expect(bitmap.info.width).toBe(16);
    });

    it.each([
      [
        'a link to the other tenant',
        () => {
          symlinkSync(join(betaRoot, 'profile/user/in.jpg'), join(alphaRoot, 'profile/user/link.jpg'));
          return '/data/profile/user/link.jpg';
        },
      ],
      [
        'a linked directory',
        () => {
          symlinkSync(join(betaRoot, 'profile'), join(alphaRoot, 'other'));
          return '/data/other/user/in.jpg';
        },
      ],
      ['the host path of the other tenant', () => join(betaRoot, 'profile/user/in.jpg')],
      ['a climb out of the media location', () => '/data/../beta/profile/user/in.jpg'],
    ])('refuses %s', async (_label, plant) => {
      const path = plant();
      await expect(asAlpha(() => repository.decodeImage(path, decodeOptions))).rejects.toThrow();
    });

    it('needs a tenant', async () => {
      await expect(repository.decodeImage('/data/profile/user/in.jpg', decodeOptions)).rejects.toBeInstanceOf(
        NoTenantContextError,
      );
    });
  });

  describe('generateThumbnail', () => {
    it('writes a valid image into the root of the tenant that asks', async () => {
      const decoded = await asAlpha(() => repository.decodeImage('/data/profile/user/in.jpg', decodeOptions));
      await asAlpha(() => repository.generateThumbnail(decoded, thumbnailOptions, '/data/profile/user/out.jpeg'));

      const metadata = await sharp(join(alphaRoot, 'profile/user/out.jpeg')).metadata();
      expect(metadata.format).toBe('jpeg');
      expect(metadata.width).toBe(32);
      expect(readdirSync(join(betaRoot, 'profile/user'))).toEqual(['in.jpg']);
    });

    it('replaces what is there, completely', async () => {
      write(alphaRoot, 'profile/user/out.jpeg', Buffer.alloc(100_000, 1));
      const decoded = await asAlpha(() => repository.decodeImage('/data/profile/user/in.jpg', decodeOptions));
      await asAlpha(() => repository.generateThumbnail(decoded, thumbnailOptions, '/data/profile/user/out.jpeg'));
      const metadata = await sharp(join(alphaRoot, 'profile/user/out.jpeg')).metadata();
      expect(metadata.width).toBe(32);
      expect(readFileSync(join(alphaRoot, 'profile/user/out.jpeg')).length).toBeLessThan(100_000);
    });

    it('refuses to write through a link, a linked directory, a dangling link, a host path or a climb', async () => {
      const decoded = await asAlpha(() => repository.decodeImage('/data/profile/user/in.jpg', decodeOptions));
      symlinkSync(join(betaRoot, 'profile/user/in.jpg'), join(alphaRoot, 'profile/user/link.jpeg'));
      symlinkSync(join(betaRoot, 'profile'), join(alphaRoot, 'other'));
      symlinkSync(join(betaRoot, 'profile/user/planted.jpeg'), join(alphaRoot, 'profile/user/dangling.jpeg'));
      const before = readFileSync(join(betaRoot, 'profile/user/in.jpg'));

      for (const target of [
        '/data/profile/user/link.jpeg',
        '/data/other/user/out.jpeg',
        '/data/profile/user/dangling.jpeg',
        join(betaRoot, 'profile/user/out.jpeg'),
        '/data/../beta/profile/user/out.jpeg',
      ]) {
        await expect(
          asAlpha(() => repository.generateThumbnail(decoded, thumbnailOptions, target)),
          target,
        ).rejects.toThrow();
      }

      expect(readFileSync(join(betaRoot, 'profile/user/in.jpg'))).toEqual(before);
      expect(readdirSync(join(betaRoot, 'profile/user'))).toEqual(['in.jpg']);
    });

    it('needs a tenant', async () => {
      const decoded = await asAlpha(() => repository.decodeImage('/data/profile/user/in.jpg', decodeOptions));
      await expect(
        repository.generateThumbnail(decoded, thumbnailOptions, '/data/profile/user/out.jpeg'),
      ).rejects.toBeInstanceOf(NoTenantContextError);
    });
  });

  describe('everything else that takes a path', () => {
    it.each(Object.entries(WORKER_ONLY_CALLS))('%s refuses on a shared API', async (_name, call) => {
      await expect(asAlpha(() => call(repository))).rejects.toThrow(/shared API/);
    });

    it('still takes bytes where it does not need a path', async () => {
      const metadata = await asAlpha(async () => repository.getImageMetadata(await colour(24, '#123456')));
      expect(metadata.width).toBe(24);
    });
  });

  describe('descriptors', () => {
    it('does not leak, also when it fails', async () => {
      symlinkSync(join(betaRoot, 'profile'), join(alphaRoot, 'other'));
      const decoded = await asAlpha(() => repository.decodeImage('/data/profile/user/in.jpg', decodeOptions));
      await settle();
      const before = openDescriptors();
      for (let round = 0; round < 20; round++) {
        await asAlpha(async () => {
          await repository.decodeImage('/data/profile/user/in.jpg', decodeOptions);
          await repository.decodeImage('/data/other/user/in.jpg', decodeOptions).catch(() => {});
          await repository.decodeImage('/data/profile/user/absent.jpg', decodeOptions).catch(() => {});
          await repository.generateThumbnail(decoded, thumbnailOptions, '/data/profile/user/out.jpeg');
          await repository.generateThumbnail(decoded, thumbnailOptions, '/data/other/user/out.jpeg').catch(() => {});
        });
      }
      await settle();
      expect(openDescriptors()).toBe(before);
    });
  });

  describe('covers MediaRepository', () => {
    const original = new MediaRepository(logger);

    it('replaces every method, or says why not', () => {
      const missing = notOverridden(original, repository).filter((name) => !(name in ALLOWED));
      expect(missing, `MediaRepository members the tenant-aware one does not replace: ${missing.join(', ')}`).toEqual(
        [],
      );
    });

    it('keeps a list that is exactly what is needed', () => {
      const unused = notOverridden(original, repository);
      const stale = Object.keys(ALLOWED).filter((name) => !unused.includes(name));
      expect(stale, `Allowed, but it does not exist or is replaced after all: ${stale.join(', ')}`).toEqual([]);
    });

    it('has a test for every path-taking method it refuses', () => {
      const replaced = [...membersOf(original)].filter((name) => !(name in ALLOWED));
      const tested = new Set(Object.keys(WORKER_ONLY_CALLS).map((name) => name.replace(/ \(.*\)$/, '')));
      const untested = replaced.filter(
        (name) => !['decodeImage', 'generateThumbnail'].includes(name) && !tested.has(name),
      );
      expect(untested).toEqual([]);
    });
  });
});
