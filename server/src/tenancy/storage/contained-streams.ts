import type { FileHandle } from 'node:fs/promises';
import { Readable, Writable } from 'node:stream';

/**
PixelUnion: streams on a file handle that was opened through `ContainedFs`.

Nothing here knows about tenants or paths. The tenant was fixed by whoever made `open`, at
the moment the stream was made, so what runs later (in a socket callback, in a pipe, after the
request is gone) cannot end up in another tenant's directory. The stream owns the handle: it
is closed when the stream ends, fails or is destroyed, also when it never got to read.
*/

const CHUNK = 64 * 1024;

type Done = (error?: Error | null) => void;

const errorOf = async (work: () => Promise<unknown>): Promise<Error | null> => {
  try {
    await work();
    return null;
  } catch (error) {
    return error as Error;
  }
};

const closeAndReport = async (handle: FileHandle | undefined, error: Error | null, callback: Done) => {
  await handle?.close().catch(() => {});
  callback(error);
};

class ContainedReadStream extends Readable {
  private handle?: FileHandle;

  constructor(private readonly source: FileHandle | (() => Promise<FileHandle>)) {
    super({ highWaterMark: CHUNK });
    if (typeof source !== 'function') {
      this.handle = source;
    }
  }

  override _construct(callback: Done) {
    const { source } = this;
    if (typeof source !== 'function') {
      return callback();
    }
    void errorOf(async () => {
      this.handle = await source();
    }).then(callback);
  }

  override _read(size: number) {
    const buffer = Buffer.allocUnsafe(size);
    void errorOf(async () => {
      const { bytesRead } = await this.handle!.read(buffer, 0, size, null);
      this.push(bytesRead > 0 ? buffer.subarray(0, bytesRead) : null);
    }).then((error) => error && this.destroy(error));
  }

  override _destroy(error: Error | null, callback: Done) {
    void closeAndReport(this.handle, error, callback);
  }
}

class ContainedWriteStream extends Writable {
  private handle?: FileHandle;

  constructor(private readonly open: () => Promise<FileHandle>) {
    super();
  }

  override _construct(callback: Done) {
    void errorOf(async () => {
      this.handle = await this.open();
    }).then(callback);
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: Done) {
    void errorOf(async () => {
      for (let offset = 0; offset < chunk.length;) {
        const { bytesWritten } = await this.handle!.write(chunk, offset, chunk.length - offset, null);
        offset += bytesWritten;
      }
    }).then(callback);
  }

  override _final(callback: Done) {
    void errorOf(() => this.handle!.sync()).then(callback);
  }

  override _destroy(error: Error | null, callback: Done) {
    void closeAndReport(this.handle, error, callback);
  }
}

/** A stream over an open handle, or over a handle that is opened when the stream starts. */
export const containedReadStream = (source: FileHandle | (() => Promise<FileHandle>)): Readable =>
  new ContainedReadStream(source);

/** Opens the file when the stream starts, as the caller's `open` says, and flushes it before it is closed. */
export const containedWriteStream = (open: () => Promise<FileHandle>): Writable => new ContainedWriteStream(open);
