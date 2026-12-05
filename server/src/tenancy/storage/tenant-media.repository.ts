import { Injectable } from '@nestjs/common';
import { constants } from 'node:fs';
import { Writable } from 'node:stream';
import { Exif } from 'src/database.js';
import { MediaRepository, type ExtractResult } from 'src/repositories/media.repository.js';
import { containedFs } from 'src/tenancy/storage/shared-contained-fs.js';
import { currentTenant } from 'src/tenancy/tenant-context.js';
import type {
  Bitmap,
  DecodeToBufferOptions,
  GenerateThumbnailOptions,
  ImageDimensions,
  ProbeOptions,
  TranscodeCommand,
  VideoInfo,
  VideoPacketInfo,
} from 'src/types.js';

/**
PixelUnion: the media repository of a shared API.

The base class hands paths to sharp, exiftool and ffmpeg, which open them on the host itself.
A stored path is not a host path, and those tools follow links. On a shared API the API only
touches a path for profile images, so those two calls go through `ContainedFs` and everything
else that takes a path is for a worker, and refuses.
*/

const WORKER_ONLY = 'is not available on a shared API: it opens paths on the host, and only a worker does that';

const READ = constants.O_RDONLY;
// O_RDWR and not O_WRONLY: where a descriptor path re-opens the same file (macOS), the flags must fit the original's.
const REPLACE = constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC;

@Injectable()
export class TenantMediaRepository extends MediaRepository {
  async decodeImage(input: string | Buffer, options: DecodeToBufferOptions): Promise<Bitmap> {
    if (typeof input !== 'string') {
      return super.decodeImage(input, options);
    }

    const tenant = currentTenant('image decoding');
    // The bytes, not a descriptor path: sharp opens a path itself, and may do so more than once.
    const handle = await containedFs.open(tenant, input, READ);
    let bytes: Buffer;
    try {
      bytes = await handle.readFile();
    } finally {
      await handle.close();
    }
    return super.decodeImage(bytes, options);
  }

  async generateThumbnail(image: Bitmap, options: GenerateThumbnailOptions, output: string): Promise<void> {
    const tenant = currentTenant('thumbnail generation');
    // sharp writes to the path it is given. The file is created and emptied here, through the contained
    // open, and sharp is handed the descriptor of that file, so it cannot be sent anywhere else.
    const handle = await containedFs.open(tenant, output, REPLACE);
    try {
      await super.generateThumbnail(image, options, containedFs.fdPath(handle.fd));
    } finally {
      await handle.close();
    }
  }

  getImageMetadata(input: string | Buffer): Promise<ImageDimensions & { isTransparent: boolean }> {
    if (typeof input === 'string') {
      return Promise.reject(new Error(`getImageMetadata of a path ${WORKER_ONLY}`));
    }
    return super.getImageMetadata(input);
  }

  extract(_input: string): Promise<ExtractResult | null> {
    return Promise.reject(new Error(`extract ${WORKER_ONLY}`));
  }

  writeExif(_tags: Partial<Exif>, _output: string): Promise<boolean> {
    return Promise.reject(new Error(`writeExif ${WORKER_ONLY}`));
  }

  copyTagGroup(_tagGroup: string, _source: string, _target: string): Promise<boolean> {
    return Promise.reject(new Error(`copyTagGroup ${WORKER_ONLY}`));
  }

  probe(_input: string, _options?: ProbeOptions): Promise<VideoInfo> {
    return Promise.reject(new Error(`probe ${WORKER_ONLY}`));
  }

  probePackets(_input: string, _streamIndex: number): Promise<VideoPacketInfo | null> {
    return Promise.reject(new Error(`probePackets ${WORKER_ONLY}`));
  }

  transcode(_input: string, _output: string | Writable, _options: TranscodeCommand): Promise<void> {
    return Promise.reject(new Error(`transcode ${WORKER_ONLY}`));
  }
}
