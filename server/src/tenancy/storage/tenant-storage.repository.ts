import { Injectable } from '@nestjs/common';
import { ZipArchive } from 'archiver';
import { Dirent, ReadOptionsWithBuffer, Stats, constants, watch } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { CrawlOptionsDto, WalkOptionsDto } from 'src/dtos/library.dto.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  DiskUsage,
  ImmichReadStream,
  ImmichZipStream,
  StorageRepository,
  WatchEvents,
  WatchOptions,
} from 'src/repositories/storage.repository.js';
import { TenantPathError, type TenantFiles } from 'src/tenancy/storage/contained-fs.js';
import { containedReadStream, containedWriteStream } from 'src/tenancy/storage/contained-streams.js';
import { containedFs } from 'src/tenancy/storage/shared-contained-fs.js';
import { currentTenant } from 'src/tenancy/tenant-context.js';

/**
PixelUnion: the storage repository of a shared API.

Every path in here is a stored path, the way the tenant's database has it (`/data/upload/...`).
It is turned into file access by `ContainedFs`, for the tenant of the call, and nowhere else:
this file never builds a host path and hands it to node. The rules, all from `contained-fs.ts`:

- The tenant is read from the context on the first line of every method, not later. A method
  that returns a stream, or does its I/O after an await, keeps that tenant.
- No symbolic link is followed at any part of a path. Content is only reached through
  `ContainedFs.open` (a regular file, no link at the end); inside `withParent` only calls that
  do not follow a link at the last part are used (unlink, rename, rmdir, lstat).
- What comes out are stored paths and names, never host paths.

What the original does with errors is kept: a missing file stays ENOENT, an existing one
stays EEXIST, `unlink` still forgives a file that is gone.
*/

const WORKER_ONLY = 'is not available on a shared API: it reads the host, and only a worker does that';

const READ = constants.O_RDONLY;
// What `flags: 'w'`, `'wx'` and `'r+'` mean for fs.writeFile and fs.createWriteStream.
const WRITE_TRUNCATE = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC;
const WRITE_EXCLUSIVE = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_EXCL;
const READ_WRITE = constants.O_RDWR;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

const notPlain = (path: string) =>
  new TenantPathError('not_plain', `Refusing a path that is not made of plain directories and files: ${path}`);

/** An error of the archive itself, which has been reported already. */
class ArchiveFailure extends Error {}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

@Injectable()
export class TenantStorageRepository extends StorageRepository {
  // The base class keeps its logger private.
  private readonly tenantLogger: LoggingRepository;

  constructor(logger: LoggingRepository) {
    super(logger);
    this.tenantLogger = logger;
  }

  private files(): TenantFiles {
    return currentTenant('file storage');
  }

  /** lstat of a path of the tenant. The media location itself is described by the directory behind it. */
  private async lstat(files: TenantFiles, path: string): Promise<Stats> {
    if (containedFs.segments(files, path).length === 0) {
      return containedFs.withDir(files, path, {}, (dir) => fs.stat(dir));
    }
    return containedFs.withParent(files, path, {}, (dir, name) => fs.lstat(`${dir}/${name}`));
  }

  /** Like lstat, but a symbolic link is an error: nothing here describes what a link points at. */
  private async lstatPlain(files: TenantFiles, path: string): Promise<Stats> {
    const stats = await this.lstat(files, path);
    if (stats.isSymbolicLink()) {
      throw notPlain(path);
    }
    return stats;
  }

  private stored(files: TenantFiles, path: string) {
    return containedFs.storedPath(files, containedFs.segments(files, path));
  }

  private async withFile<T>(
    files: TenantFiles,
    path: string,
    flags: number,
    fn: (handle: FileHandle) => Promise<T>,
  ): Promise<T> {
    const handle = await containedFs.open(files, path, flags);
    try {
      return await fn(handle);
    } finally {
      await handle.close();
    }
  }

  async realpath(filepath: string): Promise<string> {
    const files = this.files();
    // No link is followed, so the real path of a path that exists is its normalised form.
    await this.lstatPlain(files, filepath);
    return this.stored(files, filepath);
  }

  async readdir(folder: string): Promise<string[]> {
    const files = this.files();
    return containedFs.withDir(files, folder, {}, (dir) => fs.readdir(dir));
  }

  async readdirWithTypes(folder: string): Promise<Dirent[]> {
    const files = this.files();
    const stored = this.stored(files, folder);
    const entries = await containedFs.withDir(files, folder, {}, (dir) => fs.readdir(dir, { withFileTypes: true }));
    // A Dirent carries the path it was listed from, which here is a descriptor path.
    for (const entry of entries) {
      for (const property of ['parentPath', 'path']) {
        if (property in entry) {
          Object.defineProperty(entry, property, {
            value: stored,
            writable: true,
            configurable: true,
            enumerable: true,
          });
        }
      }
    }
    return entries;
  }

  async copyFile(source: string, target: string): Promise<void> {
    const files = this.files();
    await this.withFile(files, source, READ, async (from) => {
      const stats = await from.stat();
      // Created with the mode of the source, like fs.copyFile. Not truncated before it is known not to be the source.
      await this.withFile(files, target, constants.O_WRONLY | constants.O_CREAT, async (to) => {
        const written = await to.stat();
        if (written.ino === stats.ino && written.dev === stats.dev) {
          throw Object.assign(new Error(`EINVAL: invalid argument, copyfile '${source}' -> '${target}'`), {
            code: 'EINVAL',
            syscall: 'copyfile',
          });
        }
        await to.truncate(0);
        await to.chmod(stats.mode & 0o777).catch(() => {});

        const buffer = Buffer.allocUnsafe(256 * 1024);
        let position = 0;
        for (;;) {
          const { bytesRead } = await from.read(buffer, 0, buffer.length, position);
          if (bytesRead === 0) {
            return;
          }
          for (let offset = 0; offset < bytesRead;) {
            const { bytesWritten } = await to.write(buffer, offset, bytesRead - offset, position + offset);
            offset += bytesWritten;
          }
          position += bytesRead;
        }
      });
    });
  }

  async stat(filepath: string): Promise<Stats> {
    return this.lstatPlain(this.files(), filepath);
  }

  async createFile(filepath: string, buffer: Buffer): Promise<void> {
    const files = this.files();
    await this.withFile(files, filepath, WRITE_EXCLUSIVE, (handle) => handle.writeFile(buffer));
  }

  createWriteStream(filepath: string): Writable {
    const files = this.files();
    // Opened when the stream starts, with the tenant of this call, and flushed when it ends.
    return containedWriteStream(() => containedFs.open(files, filepath, WRITE_TRUNCATE));
  }

  async createOrOverwriteFile(filepath: string, buffer: Buffer): Promise<void> {
    const files = this.files();
    await this.withFile(files, filepath, WRITE_TRUNCATE, (handle) => handle.writeFile(buffer));
  }

  async overwriteFile(filepath: string, buffer: Buffer): Promise<void> {
    const files = this.files();
    await this.withFile(files, filepath, READ_WRITE, (handle) => handle.writeFile(buffer));
  }

  async rename(source: string, target: string): Promise<void> {
    const files = this.files();
    // Both directories stay pinned until the rename is done. A link at the end of either path is
    // renamed or replaced as a link, never followed.
    await containedFs.withParent(files, source, {}, (sourceDir, sourceName) =>
      containedFs.withParent(files, target, {}, (targetDir, targetName) =>
        fs.rename(`${sourceDir}/${sourceName}`, `${targetDir}/${targetName}`),
      ),
    );
  }

  async utimes(filepath: string, atime: Date, mtime: Date): Promise<void> {
    const files = this.files();
    // Files only: the times are set on the descriptor of a regular file that was opened without following a link.
    await this.withFile(files, filepath, READ, (handle) => handle.utimes(atime, mtime));
  }

  createZipStream(): ImmichZipStream {
    const files = this.files();
    const archive = new ZipArchive({ store: true });
    const queue: { input: string; filename: string }[] = [];

    // archiver opens every file it is given when it is given, which for a few thousand files is a few thousand
    // descriptors. Here the paths wait in a list and one file is open at a time, while its entry is written.
    const addFile = (input: string, filename: string) => {
      queue.push({ input, filename });
    };

    const finalize = async () => {
      try {
        await this.fillArchive(files, archive, queue);
        await archive.finalize();
      } catch (error) {
        // Nobody awaits this: the failure belongs to the stream.
        archive.destroy(error instanceof ArchiveFailure ? undefined : (error as Error));
      }
    };

    return { stream: archive, addFile, finalize };
  }

  private async fillArchive(
    files: TenantFiles,
    archive: ZipArchive,
    queue: { input: string; filename: string }[],
  ): Promise<void> {
    for (const { input, filename } of queue) {
      if (archive.destroyed) {
        return;
      }

      let handle: FileHandle;
      try {
        handle = await containedFs.open(files, input, READ);
      } catch (error) {
        // Like archiver does for a file that is not there: it is left out and the rest goes on.
        this.tenantLogger.warn(`Leaving ${input} out of the archive: ${(error as Error).message}`);
        continue;
      }

      let stream: Readable | undefined;
      try {
        const { mtime } = await handle.stat();
        stream = containedReadStream(handle);
        const processed = this.entryProcessed(archive);
        archive.append(stream, { name: filename, mode: 0o644, date: mtime });
        await processed;
      } finally {
        if (stream) {
          stream.destroy();
        } else {
          await handle.close().catch(() => {});
        }
      }
    }
  }

  private entryProcessed(archive: ZipArchive) {
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        archive.off('entry', done);
        archive.off('error', fail);
        archive.off('close', done);
      };
      const done = () => {
        cleanup();
        resolve();
      };
      const fail = (error: Error) => {
        cleanup();
        reject(new ArchiveFailure(error.message));
      };
      archive.on('entry', done);
      archive.on('error', fail);
      archive.on('close', done);
    });
  }

  createPlainReadStream(filepath: string): Readable {
    const files = this.files();
    return containedReadStream(() => containedFs.open(files, filepath, READ));
  }

  async createReadStream(filepath: string, mimeType?: string | null): Promise<ImmichReadStream> {
    const files = this.files();
    // Size and content come from the same descriptor, so they cannot disagree.
    const handle = await containedFs.open(files, filepath, READ);
    try {
      const { size } = await handle.stat();
      return { stream: containedReadStream(handle), length: size, type: mimeType || undefined };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async readFile(filepath: string, options?: ReadOptionsWithBuffer<Buffer>): Promise<Buffer> {
    const files = this.files();
    return this.withFile(files, filepath, READ, async (handle) => {
      if (options) {
        const { buffer } = await handle.read(options);
        return buffer as Buffer;
      }
      return handle.readFile();
    });
  }

  async readJsonFile<T>(filepath: string): Promise<T> {
    const files = this.files();
    const text = await this.withFile(files, filepath, READ, (handle) => handle.readFile('utf8'));
    return JSON.parse(text) as T;
  }

  async checkFileExists(filepath: string, mode = constants.F_OK): Promise<boolean> {
    const files = this.files();
    try {
      const stats = await this.lstatPlain(files, filepath);
      if (mode === constants.F_OK) {
        return true;
      }
      if (stats.isDirectory()) {
        await containedFs.withDir(files, filepath, {}, (dir) => fs.access(dir, mode));
      } else {
        // access() would follow a link swapped in after the check, so it is asked of the open file.
        await this.withFile(files, filepath, READ, (handle) => fs.access(containedFs.fdPath(handle.fd), mode));
      }
      return true;
    } catch {
      return false;
    }
  }

  async unlink(file: string): Promise<void> {
    const files = this.files();
    try {
      await containedFs.withParent(files, file, {}, (dir, name) => fs.unlink(`${dir}/${name}`));
    } catch (error) {
      if (codeOf(error) === 'ENOENT') {
        this.tenantLogger.warn(`File ${file} does not exist.`);
      } else {
        throw error;
      }
    }
  }

  async unlinkDir(folder: string, options: { recursive?: boolean; force?: boolean }): Promise<void> {
    const files = this.files();
    try {
      await this.remove(files, folder, options);
    } catch (error) {
      if (!(options.force && codeOf(error) === 'ENOENT')) {
        throw error;
      }
    }
  }

  /**
  Node's recursive rm walks down by path, and a directory that is swapped for a link between its
  lstat and its readdir is followed. Here every level is reached from the root again, through
  `ContainedFs`, so a link planted at any moment is refused and never followed.
  */
  private async remove(files: TenantFiles, path: string, options: { recursive?: boolean; force?: boolean }) {
    const unlinkOne = (target: string) =>
      containedFs.withParent(files, target, {}, (dir, name) => fs.unlink(`${dir}/${name}`));

    if (containedFs.segments(files, path).length === 0) {
      throw new TenantPathError('invalid', 'Refusing to remove the media location itself');
    }
    const stats = await this.lstat(files, path);
    if (!stats.isDirectory()) {
      return unlinkOne(path);
    }
    if (!options.recursive) {
      throw Object.assign(new Error(`Path is a directory: rm returned EISDIR (is a directory) ${path}`), {
        code: 'ERR_FS_EISDIR',
      });
    }

    const stored = this.stored(files, path);
    // fs.rm retries a directory that is not empty yet, because something else is writing into it.
    for (let attempt = 0; ; attempt++) {
      const entries = await containedFs.withDir(files, stored, {}, (dir) => fs.readdir(dir, { withFileTypes: true }));
      for (const entry of entries) {
        const child = `${stored}/${entry.name}`;
        try {
          await (entry.isDirectory() ? this.remove(files, child, options) : unlinkOne(child));
        } catch (error) {
          if (!(options.force && codeOf(error) === 'ENOENT')) {
            throw error;
          }
        }
      }
      try {
        await containedFs.withParent(files, stored, {}, (dir, name) => fs.rmdir(`${dir}/${name}`));
        return;
      } catch (error) {
        if (!['ENOTEMPTY', 'EBUSY'].includes(codeOf(error) ?? '') || attempt >= 5) {
          throw error;
        }
        await sleep(100);
      }
    }
  }

  async removeEmptyDirs(directory: string, self: boolean = false): Promise<void> {
    const files = this.files();
    await this.sweep(files, this.stored(files, directory), self);
  }

  private async sweep(files: TenantFiles, directory: string, self: boolean): Promise<void> {
    // lstat does not follow symlinks (in contrast to stat), and a link is not a directory to sweep.
    const stats = await this.lstat(files, directory);
    if (!stats.isDirectory()) {
      return;
    }

    const names = await containedFs.withDir(files, directory, {}, (dir) => fs.readdir(dir));
    for (const name of names) {
      await this.sweep(files, posix.join(directory, name), true);
    }

    if (!self) {
      return;
    }

    const updated = await containedFs.withDir(files, directory, {}, (dir) => fs.readdir(dir));
    if (updated.length === 0) {
      try {
        await containedFs.withParent(files, directory, {}, (dir, name) => fs.rmdir(`${dir}/${name}`));
      } catch (error: Error | any) {
        if (error.code !== 'ENOTEMPTY') {
          this.tenantLogger.warn(`Attempted to remove directory, but failed: ${error}`);
        }
      }
    }
  }

  mkdirSync(filepath: string): void {
    containedFs.ensureDirSync(this.files(), filepath);
  }

  existsSync(filepath: string): boolean {
    return containedFs.existsSync(this.files(), filepath);
  }

  async checkDiskUsage(folder: string): Promise<DiskUsage> {
    const files = this.files();
    const stats = await containedFs.withDir(files, folder, {}, (dir) => fs.statfs(dir));
    return {
      available: stats.bavail * stats.frsize,
      free: stats.bfree * stats.frsize,
      total: stats.blocks * stats.frsize,
    };
  }

  // External libraries are read from the host's own file system and scanned by a worker.
  crawl(_crawlOptions: CrawlOptionsDto): Promise<string[]> {
    return Promise.reject(new Error(`crawl ${WORKER_ONLY}`));
  }

  walk(_walkOptions: WalkOptionsDto): AsyncGenerator<string[]> {
    throw new Error(`walk ${WORKER_ONLY}`);
  }

  watch(_paths: string[], _options: WatchOptions, _events: Partial<WatchEvents>): () => Promise<void> {
    throw new Error(`watch ${WORKER_ONLY}`);
  }

  watchDir = ((): never => {
    throw new Error(`watchDir ${WORKER_ONLY}`);
  }) as unknown as typeof watch;
}
