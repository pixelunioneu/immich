/**
PixelUnion: file access for one tenant on a shared API.

A tenant's stored paths carry the prefix its own worker mounts (the media location, `/data`
by default). On a shared host the files are somewhere else, one directory per tenant. This
module turns a stored path into file access inside that directory and nowhere else.

The tenant's worker writes to the same directory and is not trusted. It can create a symbolic
link that points at another tenant's files, and it can swap a directory for such a link at
any moment, also between a check and the use that follows it. So the rule here is stronger
than "the real path must be inside the root":

- No symbolic link is followed anywhere below the tenant's root. Immich never creates one
  there, so a link is refused, whatever it points at.
- On Linux this cannot be raced. The path is walked one directory at a time from the root,
  each step opened with O_NOFOLLOW relative to the directory before it (through
  /proc/self/fd), and the file is then reached through the last directory that was opened.
  Swapping a directory afterwards changes nothing: the open descriptor still is the directory
  that was checked.
- Elsewhere (a developer's machine) the same rule is applied by checking each step with
  lstat first. That refuses every link that is there, but a link swapped in at the right
  moment could get through. `strategy` says which one is in use so start-up can warn.
- Only regular files are opened. A FIFO or device planted in the root is refused instead of
  blocking a thread that every tenant shares.

Nothing in here knows about tenants beyond the two paths below, and it imports nothing but
node, so it can be tested on its own.
*/
import { closeSync, constants, lstatSync, mkdirSync, openSync } from 'node:fs';
import { lstat, mkdir, open, type FileHandle } from 'node:fs/promises';
import { posix } from 'node:path';

export interface TenantFiles {
  /** Real path of the directory with the tenant's files on this host. */
  readonly mediaRoot: string;
  /** The prefix the tenant's stored paths carry. */
  readonly mediaLocation: string;
}

export type TenantPathReason =
  /** Not a usable path at all: empty, relative, or with a NUL byte. */
  | 'invalid'
  /** A path that is not under the tenant's media location. */
  | 'outside'
  /** A symbolic link, or something else that is not a plain directory or regular file. */
  | 'not_plain';

export class TenantPathError extends Error {
  constructor(
    readonly reason: TenantPathReason,
    message: string,
  ) {
    super(message);
    this.name = 'TenantPathError';
  }
}

export type ContainedFsStrategy =
  /** Walk from the root through open directory descriptors. Cannot be raced. Linux only. */
  | 'anchored'
  /** Check each step with lstat, then use the path. Refuses links, but can be raced. */
  | 'checked';

export interface PinnedDir {
  /** A path that reaches the directory. Use it only until `release()`. */
  readonly path: string;
  release(): Promise<void>;
}

export interface OpenOptions {
  /** Create missing directories on the way to the file. */
  createParents?: boolean;
  mode?: number;
}

const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
// O_NONBLOCK: opening a FIFO without it waits for a writer, on a thread all tenants share.
const FILE_FLAGS = constants.O_NOFOLLOW | constants.O_NONBLOCK;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

const NOT_PLAIN_CODES = new Set(['ELOOP', 'ENOTDIR', 'EMLINK']);

const notPlain = (storedPath: string) =>
  new TenantPathError('not_plain', `Refusing a path that is not made of plain directories and files: ${storedPath}`);

/** Errors keep their code, but name the stored path instead of a descriptor path. */
const describe = (error: unknown, storedPath: string): unknown => {
  if (error instanceof TenantPathError) {
    return error;
  }
  // Only file system errors are rewritten; anything else `fn` threw passes through untouched.
  const { code, errno, syscall } = (error ?? {}) as NodeJS.ErrnoException;
  if (typeof code !== 'string' || typeof syscall !== 'string') {
    return error;
  }
  if (NOT_PLAIN_CODES.has(code)) {
    return notPlain(storedPath);
  }
  return Object.assign(new Error(`${code}: ${syscall} '${storedPath}'`), {
    code,
    errno,
    syscall,
    path: storedPath,
  });
};

export const defaultContainedFsStrategy = (): ContainedFsStrategy =>
  process.platform === 'linux' ? 'anchored' : 'checked';

export class ContainedFs {
  constructor(readonly strategy: ContainedFsStrategy = defaultContainedFsStrategy()) {
    if (strategy === 'anchored' && process.platform !== 'linux') {
      throw new Error('The anchored strategy needs /proc/self/fd and is only available on Linux');
    }
  }

  /**
  The parts of a stored path below the media location. Throws unless the path is under it.
  `..` is resolved by text alone, which is the same as on disk because no link is followed.
  */
  segments(files: TenantFiles, storedPath: string): string[] {
    if (typeof storedPath !== 'string' || storedPath.length === 0 || storedPath.includes('\0')) {
      throw new TenantPathError('invalid', 'Refusing an empty or malformed path');
    }
    if (!storedPath.startsWith('/')) {
      throw new TenantPathError('invalid', `Refusing a relative path: ${storedPath}`);
    }

    const normalized = posix.normalize(storedPath);
    const { mediaLocation } = files;
    if (normalized !== mediaLocation && !normalized.startsWith(`${mediaLocation}/`)) {
      throw new TenantPathError('outside', `Refusing a path outside the media location: ${storedPath}`);
    }

    return normalized
      .slice(mediaLocation.length)
      .split('/')
      .filter((segment) => segment.length > 0);
  }

  /** The stored path for parts below the media location; the reverse of `segments`. */
  storedPath(files: TenantFiles, segments: string[]): string {
    return segments.length === 0 ? files.mediaLocation : `${files.mediaLocation}/${segments.join('/')}`;
  }

  /** A path for an open descriptor, for code that can only take a path. */
  fdPath(fd: number): string {
    return process.platform === 'linux' ? `/proc/self/fd/${fd}` : `/dev/fd/${fd}`;
  }

  /** Reach a directory of the tenant. The caller must `release()` it. */
  async pinDir(files: TenantFiles, storedDir: string, options: { create?: boolean } = {}): Promise<PinnedDir> {
    const segments = this.segments(files, storedDir);
    try {
      return this.strategy === 'anchored'
        ? await this.pinAnchored(files.mediaRoot, segments, options.create ?? false)
        : await this.pinChecked(files.mediaRoot, segments, options.create ?? false);
    } catch (error) {
      throw describe(error, storedDir);
    }
  }

  async withDir<T>(
    files: TenantFiles,
    storedDir: string,
    options: { create?: boolean },
    fn: (dirPath: string) => Promise<T>,
  ): Promise<T> {
    const dir = await this.pinDir(files, storedDir, options);
    try {
      return await fn(dir.path);
    } catch (error) {
      throw describe(error, storedDir);
    } finally {
      await dir.release();
    }
  }

  /**
  Reach the directory a path is in, and hand its location and the last part of the path to
  `fn`. Whatever `fn` does with `${dirPath}/${name}` must not follow a link at `name`:
  unlink, rename, rmdir, mkdir and lstat do not; stat, utimes, copyFile and a plain open do.
  */
  async withParent<T>(
    files: TenantFiles,
    storedPath: string,
    options: { create?: boolean },
    fn: (dirPath: string, name: string) => Promise<T>,
  ): Promise<T> {
    const segments = this.segments(files, storedPath);
    const name = segments.pop();
    if (name === undefined) {
      throw new TenantPathError('invalid', 'Refusing to use the media location itself as a file');
    }
    const parent = this.storedPath(files, segments);
    const dir = await this.pinDir(files, parent, options);
    try {
      return await fn(dir.path, name);
    } catch (error) {
      throw describe(error, storedPath);
    } finally {
      await dir.release();
    }
  }

  /**
  Open a regular file of the tenant. `flags` are the usual open flags; a link at the last
  part of the path is refused, and so is anything that is not a regular file.
  */
  async open(files: TenantFiles, storedPath: string, flags: number, options: OpenOptions = {}): Promise<FileHandle> {
    return this.withParent(files, storedPath, { create: options.createParents }, async (dirPath, name) => {
      const handle = await open(`${dirPath}/${name}`, flags | FILE_FLAGS, options.mode);
      try {
        const stats = await handle.stat();
        if (!stats.isFile()) {
          throw notPlain(storedPath);
        }
      } catch (error) {
        await handle.close();
        throw error;
      }
      return handle;
    });
  }

  /** Create a directory of the tenant and the ones above it, like `mkdir -p`. */
  ensureDirSync(files: TenantFiles, storedDir: string): void {
    const segments = this.segments(files, storedDir);
    try {
      if (this.strategy === 'anchored') {
        closeSync(this.walkAnchoredSync(files.mediaRoot, segments, true));
      } else {
        this.walkCheckedSync(files.mediaRoot, segments, true);
      }
    } catch (error) {
      throw describe(error, storedDir);
    }
  }

  /** Whether a path of the tenant exists. A link counts as existing; it is never followed. */
  existsSync(files: TenantFiles, storedPath: string): boolean {
    const segments = this.segments(files, storedPath);
    const name = segments.pop();
    try {
      if (this.strategy === 'anchored') {
        const fd = this.walkAnchoredSync(files.mediaRoot, segments, false);
        try {
          if (name !== undefined) {
            lstatSync(`/proc/self/fd/${fd}/${name}`);
          }
        } finally {
          closeSync(fd);
        }
      } else {
        const dir = this.walkCheckedSync(files.mediaRoot, segments, false);
        if (name !== undefined) {
          lstatSync(`${dir}/${name}`);
        }
      }
      return true;
    } catch (error) {
      if (codeOf(error) === 'ENOENT') {
        return false;
      }
      throw describe(error, storedPath);
    }
  }

  private async pinAnchored(root: string, segments: string[], create: boolean): Promise<PinnedDir> {
    let handle = await open(root, DIRECTORY_FLAGS);
    try {
      for (const segment of segments) {
        const next = `/proc/self/fd/${handle.fd}/${segment}`;
        let child: FileHandle;
        try {
          child = await open(next, DIRECTORY_FLAGS);
        } catch (error) {
          if (!create || codeOf(error) !== 'ENOENT') {
            throw error;
          }
          await mkdir(next).catch((mkdirError) => {
            if (codeOf(mkdirError) !== 'EEXIST') {
              throw mkdirError;
            }
          });
          child = await open(next, DIRECTORY_FLAGS);
        }
        const parent = handle;
        handle = child;
        await parent.close();
      }
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }

    const pinned = handle;
    return { path: `/proc/self/fd/${pinned.fd}`, release: () => pinned.close() };
  }

  private async pinChecked(root: string, segments: string[], create: boolean): Promise<PinnedDir> {
    let current = root;
    for (const segment of segments) {
      current += `/${segment}`;
      let stats;
      try {
        stats = await lstat(current);
      } catch (error) {
        if (!create || codeOf(error) !== 'ENOENT') {
          throw error;
        }
        await mkdir(current).catch((mkdirError) => {
          if (codeOf(mkdirError) !== 'EEXIST') {
            throw mkdirError;
          }
        });
        stats = await lstat(current);
      }
      if (!stats.isDirectory()) {
        throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR', syscall: 'lstat' });
      }
    }
    return { path: current, release: () => Promise.resolve() };
  }

  private walkAnchoredSync(root: string, segments: string[], create: boolean): number {
    let fd = openSync(root, DIRECTORY_FLAGS);
    try {
      for (const segment of segments) {
        const next = `/proc/self/fd/${fd}/${segment}`;
        let child: number;
        try {
          child = openSync(next, DIRECTORY_FLAGS);
        } catch (error) {
          if (!create || codeOf(error) !== 'ENOENT') {
            throw error;
          }
          try {
            mkdirSync(next);
          } catch (mkdirError) {
            if (codeOf(mkdirError) !== 'EEXIST') {
              throw mkdirError;
            }
          }
          child = openSync(next, DIRECTORY_FLAGS);
        }
        closeSync(fd);
        fd = child;
      }
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    return fd;
  }

  private walkCheckedSync(root: string, segments: string[], create: boolean): string {
    let current = root;
    for (const segment of segments) {
      current += `/${segment}`;
      let stats;
      try {
        stats = lstatSync(current);
      } catch (error) {
        if (!create || codeOf(error) !== 'ENOENT') {
          throw error;
        }
        try {
          mkdirSync(current);
        } catch (mkdirError) {
          if (codeOf(mkdirError) !== 'EEXIST') {
            throw mkdirError;
          }
        }
        stats = lstatSync(current);
      }
      if (!stats.isDirectory()) {
        throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR', syscall: 'lstat' });
      }
    }
    return current;
  }
}
