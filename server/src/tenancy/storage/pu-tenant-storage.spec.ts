import {
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { TenantStorageRepository } from 'src/tenancy/storage/tenant-storage.repository.js';
import { NoTenantContextError, runAsTenant } from 'src/tenancy/tenant-context.js';
import type { Tenant } from 'src/tenancy/tenant.js';

/**
PixelUnion: every file operation of the tenant-aware storage repository, with two real tenant
roots next to each other and a worker that cannot be trusted: it has planted links, in the
tenant's own directory, that point into the other tenant's.
*/

const openDescriptors = () => readdirSync(process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd').length;
const attempt = (call: () => unknown) => Promise.try(call);
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const drain = async (stream: Readable) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
};

/** Names and contents of everything below a directory, to see that nothing in it changed. */
const snapshot = (dir: string, prefix = ''): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      result[path] = '<dir>';
      Object.assign(result, snapshot(join(dir, entry.name), path));
    } else if (entry.isSymbolicLink()) {
      result[path] = '<link>';
    } else {
      result[path] = readFileSync(join(dir, entry.name), 'utf8');
    }
  }
  return result;
};

describe('TenantStorageRepository', () => {
  let base: string;
  let alphaRoot: string;
  let betaRoot: string;
  let alpha: Tenant;
  let beta: Tenant;
  let repository: TenantStorageRepository;
  const logger = { setContext: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

  const asAlpha = <T>(fn: () => T) => runAsTenant(alpha, fn);
  const asBeta = <T>(fn: () => T) => runAsTenant(beta, fn);

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'pu-tenant-storage-'));
    alphaRoot = join(base, 'media', 'cell1', 'alpha');
    betaRoot = join(base, 'media', 'cell1', 'beta');
    for (const [root, name] of [
      [alphaRoot, 'alpha'],
      [betaRoot, 'beta'],
    ]) {
      mkdirSync(join(root, 'upload', 'user'), { recursive: true });
      mkdirSync(join(root, 'thumbs'), { recursive: true });
      writeFileSync(join(root, 'upload', 'user', 'photo.jpg'), `${name} photo`);
      writeFileSync(join(root, 'upload', 'user', 'note.json'), JSON.stringify({ owner: name }));
    }
    alpha = { name: 'alpha', mediaRoot: alphaRoot, mediaLocation: '/data' } as Tenant;
    beta = { name: 'beta', mediaRoot: betaRoot, mediaLocation: '/data' } as Tenant;
    repository = new TenantStorageRepository(logger as unknown as LoggingRepository);
    vi.clearAllMocks();
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  describe('inside the root', () => {
    it('gives each tenant its own bytes for the same stored path', async () => {
      await expect(asAlpha(() => repository.readFile('/data/upload/user/photo.jpg'))).resolves.toEqual(
        Buffer.from('alpha photo'),
      );
      await expect(asBeta(() => repository.readFile('/data/upload/user/photo.jpg'))).resolves.toEqual(
        Buffer.from('beta photo'),
      );
    });

    it('reads a slice, and JSON', async () => {
      const buffer = Buffer.alloc(5);
      const slice = await asAlpha(() =>
        repository.readFile('/data/upload/user/photo.jpg', { buffer, offset: 0, length: 5, position: 6 }),
      );
      expect(slice.toString()).toBe('photo');
      await expect(asAlpha(() => repository.readJsonFile('/data/upload/user/note.json'))).resolves.toEqual({
        owner: 'alpha',
      });
    });

    it('stats a file and returns its size', async () => {
      const stats = await asAlpha(() => repository.stat('/data/upload/user/photo.jpg'));
      expect(stats.size).toBe('alpha photo'.length);
      expect(stats.isFile()).toBe(true);
      const dir = await asAlpha(() => repository.stat('/data/upload/user'));
      expect(dir.isDirectory()).toBe(true);
    });

    it('creates a file exclusively, and refuses to create it twice', async () => {
      await asAlpha(() => repository.createFile('/data/upload/user/new.txt', Buffer.from('new')));
      expect(readFileSync(join(alphaRoot, 'upload/user/new.txt'), 'utf8')).toBe('new');
      await expect(
        asAlpha(() => repository.createFile('/data/upload/user/new.txt', Buffer.from('again'))),
      ).rejects.toMatchObject({ code: 'EEXIST' });
      expect(readFileSync(join(alphaRoot, 'upload/user/new.txt'), 'utf8')).toBe('new');
    });

    it('does not create the directories on the way', async () => {
      await expect(
        asAlpha(() => repository.createFile('/data/nowhere/new.txt', Buffer.from('new'))),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('creates or overwrites, and overwrites in place without creating', async () => {
      await asAlpha(() => repository.createOrOverwriteFile('/data/upload/user/photo.jpg', Buffer.from('replaced')));
      expect(readFileSync(join(alphaRoot, 'upload/user/photo.jpg'), 'utf8')).toBe('replaced');

      await asAlpha(() => repository.overwriteFile('/data/upload/user/photo.jpg', Buffer.from('XY')));
      expect(readFileSync(join(alphaRoot, 'upload/user/photo.jpg'), 'utf8')).toBe('XYplaced');

      await expect(
        asAlpha(() => repository.overwriteFile('/data/upload/user/absent.jpg', Buffer.from('x'))),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('writes a stream, and the file is complete when the stream has finished', async () => {
      const stream = asAlpha(() => repository.createWriteStream('/data/upload/user/streamed.bin'));
      await pipeline(Readable.from([Buffer.from('one '), Buffer.from('two')]), stream);
      expect(readFileSync(join(alphaRoot, 'upload/user/streamed.bin'), 'utf8')).toBe('one two');
    });

    it('truncates an existing file when a write stream is opened', async () => {
      const stream = asAlpha(() => repository.createWriteStream('/data/upload/user/photo.jpg'));
      await pipeline(Readable.from([Buffer.from('xy')]), stream);
      expect(readFileSync(join(alphaRoot, 'upload/user/photo.jpg'), 'utf8')).toBe('xy');
    });

    it('reads streams, with the tenant taken when the stream is made', async () => {
      const plain = asAlpha(() => repository.createPlainReadStream('/data/upload/user/photo.jpg'));
      // Read outside any tenant context, and while another tenant is busy.
      const [bytes, other] = await Promise.all([
        drain(plain),
        asBeta(() => drain(repository.createPlainReadStream('/data/upload/user/photo.jpg'))),
      ]);
      expect(bytes.toString()).toBe('alpha photo');
      expect(other.toString()).toBe('beta photo');
    });

    it('reads a stream with its length and type', async () => {
      const result = await asAlpha(() => repository.createReadStream('/data/upload/user/photo.jpg', 'image/jpeg'));
      expect(result.length).toBe('alpha photo'.length);
      expect(result.type).toBe('image/jpeg');
      const body = await drain(result.stream);
      expect(body.toString()).toBe('alpha photo');
    });

    it('copies a file inside the tenant, and refuses to copy a file onto itself', async () => {
      await asAlpha(() => repository.copyFile('/data/upload/user/photo.jpg', '/data/thumbs/copy.jpg'));
      expect(readFileSync(join(alphaRoot, 'thumbs/copy.jpg'), 'utf8')).toBe('alpha photo');
      await asAlpha(() => repository.copyFile('/data/upload/user/note.json', '/data/thumbs/copy.jpg'));
      expect(readFileSync(join(alphaRoot, 'thumbs/copy.jpg'), 'utf8')).toBe('{"owner":"alpha"}');
      await expect(
        asAlpha(() => repository.copyFile('/data/upload/user/photo.jpg', '/data/upload/user/photo.jpg')),
      ).rejects.toThrow();
      expect(readFileSync(join(alphaRoot, 'upload/user/photo.jpg'), 'utf8')).toBe('alpha photo');
    });

    it('renames inside the tenant', async () => {
      await asAlpha(() => repository.rename('/data/upload/user/photo.jpg', '/data/thumbs/moved.jpg'));
      expect(readFileSync(join(alphaRoot, 'thumbs/moved.jpg'), 'utf8')).toBe('alpha photo');
      await expect(asAlpha(() => repository.checkFileExists('/data/upload/user/photo.jpg'))).resolves.toBe(false);
    });

    it('sets the times of a file', async () => {
      const when = new Date('2020-01-02T03:04:05Z');
      await asAlpha(() => repository.utimes('/data/upload/user/photo.jpg', when, when));
      const stats = await asAlpha(() => repository.stat('/data/upload/user/photo.jpg'));
      expect(stats.mtime.getTime()).toBe(when.getTime());
    });

    it('lists a directory by name', async () => {
      const names = await asAlpha(() => repository.readdir('/data/upload/user'));
      expect(names.sort()).toEqual(['note.json', 'photo.jpg']);
    });

    it('lists a directory with types, naming the stored folder and not the host', async () => {
      const entries = await asAlpha(() => repository.readdirWithTypes('/data/upload'));
      expect(entries.map((entry) => [entry.name, entry.isDirectory()])).toEqual([['user', true]]);
      expect(entries[0].parentPath).toBe('/data/upload');
      // Node versions that still have the deprecated `path` must not show the host there either.
      const { path } = entries[0] as unknown as { path?: string };
      expect(path === undefined || path === '/data/upload').toBe(true);
    });

    it('creates directories like mkdir -p, and does nothing for one that is there', () => {
      asAlpha(() => repository.mkdirSync('/data/thumbs/ab/cd'));
      asAlpha(() => repository.mkdirSync('/data/thumbs/ab/cd'));
      expect(snapshot(alphaRoot)['/thumbs/ab/cd']).toBe('<dir>');
    });

    it('answers existence, for the stored path', async () => {
      expect(asAlpha(() => repository.existsSync('/data/upload/user/photo.jpg'))).toBe(true);
      expect(asAlpha(() => repository.existsSync('/data/upload/user/absent.jpg'))).toBe(false);
      await expect(asAlpha(() => repository.checkFileExists('/data/upload/user/photo.jpg'))).resolves.toBe(true);
      await expect(
        asAlpha(() => repository.checkFileExists('/data/upload/user/photo.jpg', constants.R_OK)),
      ).resolves.toBe(true);
      await expect(asAlpha(() => repository.checkFileExists('/data/upload/user/absent.jpg'))).resolves.toBe(false);
      await expect(asAlpha(() => repository.checkFileExists('/data/upload'))).resolves.toBe(true);
    });

    it('unlinks a file, and says nothing worse than a warning when it is already gone', async () => {
      await asAlpha(() => repository.unlink('/data/upload/user/photo.jpg'));
      expect(snapshot(alphaRoot)['/upload/user/photo.jpg']).toBeUndefined();
      await asAlpha(() => repository.unlink('/data/upload/user/photo.jpg'));
      await asAlpha(() => repository.unlink('/data/missing-dir/photo.jpg'));
      expect(logger.warn).toHaveBeenCalledTimes(2);
    });

    it('removes a directory tree, only with recursive, and ignores a missing one with force', async () => {
      mkdirSync(join(alphaRoot, 'thumbs/ab/cd'), { recursive: true });
      writeFileSync(join(alphaRoot, 'thumbs/ab/cd/t.webp'), 'thumb');
      await expect(asAlpha(() => repository.unlinkDir('/data/thumbs/ab', {}))).rejects.toThrow();
      await asAlpha(() => repository.unlinkDir('/data/thumbs/ab', { recursive: true, force: true }));
      expect(snapshot(alphaRoot)['/thumbs/ab']).toBeUndefined();
      await asAlpha(() => repository.unlinkDir('/data/thumbs/ab', { recursive: true, force: true }));
      await expect(asAlpha(() => repository.unlinkDir('/data/thumbs/ab', { recursive: true }))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('removes empty directories below a folder, and keeps the folder itself', async () => {
      mkdirSync(join(alphaRoot, 'thumbs/ab/cd'), { recursive: true });
      mkdirSync(join(alphaRoot, 'thumbs/ef'), { recursive: true });
      mkdirSync(join(alphaRoot, 'thumbs/gh'), { recursive: true });
      writeFileSync(join(alphaRoot, 'thumbs/gh/keep.webp'), 'keep');
      await asAlpha(() => repository.removeEmptyDirs('/data/thumbs'));
      const tree = snapshot(alphaRoot);
      expect(tree['/thumbs']).toBe('<dir>');
      expect(tree['/thumbs/ab']).toBeUndefined();
      expect(tree['/thumbs/ef']).toBeUndefined();
      expect(tree['/thumbs/gh/keep.webp']).toBe('keep');
    });

    it('reports disk usage of a directory', async () => {
      const usage = await asAlpha(() => repository.checkDiskUsage('/data/upload'));
      const original = new StorageRepository(logger as unknown as LoggingRepository);
      // Same arithmetic as the original (which has no fragment size on every platform), on the same directory.
      expect(usage).toEqual(await original.checkDiskUsage(join(alphaRoot, 'upload')));
      expect(Object.keys(usage).sort()).toEqual(['available', 'free', 'total']);
    });

    it('returns the stored path from realpath, normalised, and only for what exists', async () => {
      await expect(asAlpha(() => repository.realpath('/data//upload/./user/../user/photo.jpg'))).resolves.toBe(
        '/data/upload/user/photo.jpg',
      );
      await expect(asAlpha(() => repository.realpath('/data/upload/'))).resolves.toBe('/data/upload');
      await expect(asAlpha(() => repository.realpath('/data'))).resolves.toBe('/data');
      await expect(asAlpha(() => repository.realpath('/data/upload/user/absent.jpg'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    });

    it('never puts the host path in an error', async () => {
      const failures = await Promise.all([
        asAlpha(() => repository.readFile('/data/upload/absent.jpg')).catch((error) => error),
        asAlpha(() => repository.stat('/data/absent/absent.jpg')).catch((error) => error),
        asAlpha(() => repository.rename('/data/absent', '/data/other')).catch((error) => error),
        asAlpha(() => repository.createFile('/data/upload/user/photo.jpg', Buffer.alloc(1))).catch((error) => error),
        asAlpha(() => repository.readdir('/data/absent')).catch((error) => error),
      ]);
      for (const error of failures) {
        expect(error).toBeInstanceOf(Error);
        expect(`${error.message} ${error.path ?? ''} ${error.dest ?? ''}`).not.toContain(base);
      }
    });
  });

  describe('without a tenant', () => {
    it.each([
      ['readFile', () => repository.readFile('/data/upload/user/photo.jpg')],
      ['stat', () => repository.stat('/data/upload/user/photo.jpg')],
      ['unlink', () => repository.unlink('/data/upload/user/photo.jpg')],
      ['checkFileExists', () => repository.checkFileExists('/data/upload/user/photo.jpg')],
    ])('refuses %s', async (_name, call) => {
      await expect(attempt(call)).rejects.toBeInstanceOf(NoTenantContextError);
    });

    it.each([
      ['existsSync', () => repository.existsSync('/data/upload')],
      ['mkdirSync', () => repository.mkdirSync('/data/upload')],
      ['createWriteStream', () => repository.createWriteStream('/data/upload/x')],
      ['createPlainReadStream', () => repository.createPlainReadStream('/data/upload/x')],
      ['createZipStream', () => repository.createZipStream()],
    ])('refuses %s straight away', (_name, call) => {
      expect(call).toThrow(NoTenantContextError);
    });

    it('does not touch the host file system with the stored path', async () => {
      await expect(attempt(() => repository.readdir('/'))).rejects.toBeInstanceOf(NoTenantContextError);
    });
  });

  describe('worker-only operations', () => {
    it.each([
      ['crawl', () => repository.crawl({ pathsToCrawl: ['/data'], exclusionPatterns: [], includeHidden: false })],
      [
        'walk',
        () => repository.walk({ pathsToCrawl: ['/data'], exclusionPatterns: [], includeHidden: false, take: 10 }),
      ],
      ['watch', () => repository.watch(['/data'], {}, {})],
      ['watchDir', () => repository.watchDir('/data', () => {})],
    ])('%s throws in shared mode', async (_name, call) => {
      await expect(attempt(call)).rejects.toThrow(/shared/i);
    });
  });

  describe('what a tenant cannot reach', () => {
    const OTHER_FILE = '/upload/user/photo.jpg';

    beforeEach(() => {
      // What the worker of alpha has planted in alpha's own directory.
      symlinkSync(join(betaRoot, 'upload/user/photo.jpg'), join(alphaRoot, 'upload/user/link.jpg'));
      symlinkSync(join(betaRoot, 'upload'), join(alphaRoot, 'linked-dir'));
      symlinkSync(join(betaRoot, 'upload/user/created-by-alpha.txt'), join(alphaRoot, 'upload/user/dangling.txt'));
      symlinkSync(join(betaRoot, 'thumbs'), join(alphaRoot, 'thumbs-link'));
    });

    /** Paths that, for alpha, must lead to nothing of beta's. Built late: the roots are made per test. */
    // The last flag: the link is the last part of the path. Renaming such a path moves or replaces the link
    // itself, which is allowed, because it never reaches what the link points at.
    const traps: [string, () => string, boolean][] = [
      ['a link to the other tenant', () => '/data/upload/user/link.jpg', true],
      ['a linked directory on the way', () => '/data/linked-dir/user/photo.jpg', false],
      ["the other tenant's host path", () => join(betaRoot, 'upload/user/photo.jpg'), false],
      ['a path that climbs out of the media location', () => '/data/../beta/upload/user/photo.jpg', false],
    ];

    const readCalls: [string, (path: string) => unknown][] = [
      ['stat', (path) => repository.stat(path)],
      ['readFile', (path) => repository.readFile(path)],
      ['readFile (slice)', (path) => repository.readFile(path, { buffer: Buffer.alloc(4), offset: 0, length: 4 })],
      ['readJsonFile', (path) => repository.readJsonFile(path)],
      ['createReadStream', (path) => repository.createReadStream(path)],
      ['createPlainReadStream', (path) => drain(repository.createPlainReadStream(path))],
      ['realpath', (path) => repository.realpath(path)],
      ['copyFile (source)', (path) => repository.copyFile(path, '/data/thumbs/stolen.jpg')],
    ];

    const writeCalls: [string, (path: string) => unknown][] = [
      ['createFile', (path) => repository.createFile(path, Buffer.from('evil'))],
      ['createOrOverwriteFile', (path) => repository.createOrOverwriteFile(path, Buffer.from('evil'))],
      ['overwriteFile', (path) => repository.overwriteFile(path, Buffer.from('evil'))],
      [
        'createWriteStream',
        (path) => pipeline(Readable.from([Buffer.from('evil')]), repository.createWriteStream(path)),
      ],
      ['utimes', (path) => repository.utimes(path, new Date(0), new Date(0))],
      ['copyFile (target)', (path) => repository.copyFile('/data/upload/user/note.json', path)],
      ['rename (target)', (path) => repository.rename('/data/upload/user/note.json', path)],
      ['rename (source)', (path) => repository.rename(path, '/data/thumbs/stolen.jpg')],
    ];

    describe.each(traps)('through %s', (_label, pathOf, finalLink) => {
      it.each(readCalls)('%s is refused', async (_name, call) => {
        const path = pathOf();
        const before = snapshot(betaRoot);
        await expect(asAlpha(() => attempt(() => call(path)))).rejects.toThrow();
        expect(snapshot(betaRoot)).toEqual(before);
        expect(snapshot(alphaRoot)['/thumbs/stolen.jpg']).toBeUndefined();
      });

      it.each(writeCalls)('%s is refused and changes nothing of the other tenant', async (name, call) => {
        const path = pathOf();
        const before = snapshot(betaRoot);
        if (finalLink && name.startsWith('rename')) {
          await asAlpha(() => attempt(() => call(path))).catch(() => {});
          expect(snapshot(betaRoot)).toEqual(before);
          return;
        }
        await expect(asAlpha(() => attempt(() => call(path)))).rejects.toThrow();
        expect(snapshot(betaRoot)).toEqual(before);
        expect(snapshot(alphaRoot)['/thumbs/stolen.jpg']).toBeUndefined();
      });

      it('checkFileExists says no, also with a mode', async () => {
        const path = pathOf();
        await expect(asAlpha(() => repository.checkFileExists(path))).resolves.toBe(false);
        await expect(asAlpha(() => repository.checkFileExists(path, constants.R_OK))).resolves.toBe(false);
      });
    });

    it('does not tell whether a file of the other tenant exists', async () => {
      const present = await asAlpha(() => repository.stat('/data/linked-dir/user/photo.jpg')).catch((error) => error);
      const absent = await asAlpha(() => repository.stat('/data/linked-dir/user/nothing.jpg')).catch((error) => error);
      expect(present.message).toBe(absent.message.replace('nothing', 'photo'));
      expect(present.code).toBe(absent.code);
    });

    it('refuses a dangling link for writes, and does not create the file it points at', async () => {
      const before = snapshot(betaRoot);
      for (const [name, call] of writeCalls) {
        // Each call meets the link anew: a rename replaces it, which is allowed (see above).
        rmSync(join(alphaRoot, 'upload/user/dangling.txt'), { force: true });
        symlinkSync(join(betaRoot, 'upload/user/created-by-alpha.txt'), join(alphaRoot, 'upload/user/dangling.txt'));
        if (name.startsWith('rename')) {
          continue;
        }
        await expect(asAlpha(() => attempt(() => call('/data/upload/user/dangling.txt')))).rejects.toThrow();
        expect(snapshot(betaRoot)).toEqual(before);
      }
      expect(snapshot(betaRoot)).toEqual(before);
    });

    describe.each([
      ["the host path of the other tenant's directory", () => join(betaRoot, 'upload', 'user')],
      ['a path that climbs out of the media location', () => '/data/../beta/upload/user'],
      ['a linked directory', () => '/data/linked-dir/user'],
    ])('directory operations on %s', (_label, pathOf) => {
      const calls: [string, (path: string) => unknown][] = [
        ['readdir', (path) => repository.readdir(path)],
        ['readdirWithTypes', (path) => repository.readdirWithTypes(path)],
        ['checkDiskUsage', (path) => repository.checkDiskUsage(path)],
        ['mkdirSync', (path) => repository.mkdirSync(`${path}/made`)],
        ['unlink', (path) => repository.unlink(`${path}/photo.jpg`)],
        ['unlinkDir', (path) => repository.unlinkDir(path, { recursive: true, force: true })],
        ['unlinkDir (a file)', (path) => repository.unlinkDir(`${path}/photo.jpg`, { force: true })],
        ['removeEmptyDirs', (path) => repository.removeEmptyDirs(path)],
        ['removeEmptyDirs (self)', (path) => repository.removeEmptyDirs(path, true)],
      ];

      it.each(calls)('%s is refused and changes nothing of the other tenant', async (_name, call) => {
        mkdirSync(join(betaRoot, 'upload', 'empty'), { recursive: true });
        const path = pathOf();
        const before = snapshot(betaRoot);
        await expect(asAlpha(() => attempt(() => call(path)))).rejects.toThrow();
        expect(snapshot(betaRoot)).toEqual(before);
      });
    });

    describe('existsSync', () => {
      it('says yes for a link at the end, without following it, and also when it points nowhere', () => {
        expect(asAlpha(() => repository.existsSync('/data/upload/user/link.jpg'))).toBe(true);
        expect(asAlpha(() => repository.existsSync('/data/upload/user/dangling.txt'))).toBe(true);
        expect(asAlpha(() => repository.existsSync('/data/linked-dir'))).toBe(true);
      });

      it.each([
        ['a linked directory on the way', () => '/data/linked-dir/user/photo.jpg'],
        ["the other tenant's host path", () => join(betaRoot, 'upload/user/photo.jpg')],
        ['a path that climbs out of the media location', () => '/data/../beta/upload/user/photo.jpg'],
      ])('refuses %s, and does not say whether the file is there', (_label, pathOf) => {
        expect(() => asAlpha(() => repository.existsSync(pathOf()))).toThrow();
      });
    });

    it('refuses directory operations through a link', async () => {
      const before = snapshot(betaRoot);
      const calls: (() => unknown)[] = [
        () => repository.readdir('/data/linked-dir'),
        () => repository.readdirWithTypes('/data/linked-dir/user'),
        () => repository.checkDiskUsage('/data/linked-dir'),
        () => repository.mkdirSync('/data/linked-dir/made'),
        () => repository.unlinkDir('/data/linked-dir/user', { recursive: true, force: true }),
        () => repository.unlinkDir('/data/thumbs-link/x', { recursive: true, force: true }),
        () => repository.readdir(join(betaRoot, 'upload')),
        () => repository.readdir('/data/../beta/upload'),
        () => repository.createFile('/data/linked-dir/user/new.txt', Buffer.from('evil')),
        () => repository.unlink('/data/linked-dir/user/photo.jpg'),
      ];
      for (const call of calls) {
        let failed = false;
        try {
          await asAlpha(() => attempt(() => call()));
        } catch {
          failed = true;
        }
        expect(failed).toBe(true);
      }
      expect(snapshot(betaRoot)).toEqual(before);
    });

    it('removes a planted link as a link: the file it pointed at stays', async () => {
      await asAlpha(() => repository.unlink('/data/upload/user/link.jpg'));
      await expect(lstat(join(alphaRoot, 'upload/user/link.jpg'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(readFileSync(join(betaRoot, OTHER_FILE.slice(1)), 'utf8')).toBe('beta photo');

      await asAlpha(() => repository.unlinkDir('/data/linked-dir', { recursive: true, force: true }));
      await expect(lstat(join(alphaRoot, 'linked-dir'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(snapshot(betaRoot)['/upload/user/photo.jpg']).toBe('beta photo');
    });

    it('does not follow a link inside a tree that is removed', async () => {
      mkdirSync(join(alphaRoot, 'tree'));
      symlinkSync(join(betaRoot, 'upload'), join(alphaRoot, 'tree/inner'));
      await asAlpha(() => repository.unlinkDir('/data/tree', { recursive: true, force: true }));
      await expect(lstat(join(alphaRoot, 'tree'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(snapshot(betaRoot)['/upload/user/photo.jpg']).toBe('beta photo');
    });

    it('does not follow a link inside a tree that is swept for empty directories', async () => {
      mkdirSync(join(betaRoot, 'empty-in-beta'));
      mkdirSync(join(alphaRoot, 'sweep'));
      symlinkSync(join(betaRoot), join(alphaRoot, 'sweep/inner'));
      await asAlpha(() => repository.removeEmptyDirs('/data/sweep'));
      expect(snapshot(betaRoot)['/empty-in-beta']).toBe('<dir>');
    });

    it('refuses a FIFO instead of waiting for a writer', async () => {
      const { execFileSync } = await import('node:child_process');
      execFileSync('mkfifo', [join(alphaRoot, 'upload/user/pipe')]);
      await expect(asAlpha(() => repository.readFile('/data/upload/user/pipe'))).rejects.toThrow();
      await expect(asAlpha(() => drain(repository.createPlainReadStream('/data/upload/user/pipe')))).rejects.toThrow();
    });

    it('listing does not show the other tenant, even from a directory that links there', async () => {
      const names = await asAlpha(() => repository.readdir('/data'));
      expect(names).toContain('linked-dir');
      // Only the name of the link. Following it is refused (above).
      await expect(asAlpha(() => repository.readdir('/data/linked-dir'))).rejects.toThrow();
    });
  });

  describe('descriptors', () => {
    it('does not leak, also when operations fail', async () => {
      symlinkSync(join(betaRoot, 'upload'), join(alphaRoot, 'linked-dir'));
      await asAlpha(() => repository.stat('/data/upload/user/photo.jpg'));
      await settle();
      const before = openDescriptors();

      for (let round = 0; round < 30; round++) {
        await asAlpha(async () => {
          await repository.readFile('/data/upload/user/photo.jpg');
          await repository.readFile('/data/upload/user/absent').catch(() => {});
          await repository.readFile('/data/linked-dir/user/photo.jpg').catch(() => {});
          await repository.stat('/data/upload/user/photo.jpg');
          await repository.stat('/data/../x').catch(() => {});
          await repository.createFile(`/data/upload/user/f${round}.txt`, Buffer.from('x'));
          await repository.createFile(`/data/upload/user/f${round}.txt`, Buffer.from('x')).catch(() => {});
          await repository.overwriteFile('/data/upload/user/absent', Buffer.from('x')).catch(() => {});
          await repository.copyFile('/data/upload/user/photo.jpg', `/data/thumbs/c${round}.jpg`);
          await repository.copyFile('/data/upload/user/absent', '/data/thumbs/d.jpg').catch(() => {});
          await repository.copyFile('/data/upload/user/photo.jpg', '/data/linked-dir/c.jpg').catch(() => {});
          await repository.rename(`/data/thumbs/c${round}.jpg`, `/data/thumbs/r${round}.jpg`);
          await repository.rename('/data/absent', '/data/x').catch(() => {});
          await repository.utimes('/data/upload/user/photo.jpg', new Date(), new Date());
          await repository.utimes('/data/upload/user/absent', new Date(), new Date()).catch(() => {});
          await repository.readdir('/data/upload');
          await repository.readdirWithTypes('/data/upload');
          await repository.checkDiskUsage('/data/upload');
          await repository.checkFileExists('/data/upload/user/photo.jpg', constants.R_OK);
          await repository.realpath('/data/upload/user/photo.jpg');
          await repository.unlink(`/data/upload/user/f${round}.txt`);
          await repository.unlink('/data/linked-dir/user/photo.jpg').catch(() => {});
          await repository.removeEmptyDirs('/data/thumbs');
          await repository.unlinkDir(`/data/thumbs/r${round}.jpg`, { force: true });
          const result = await repository.createReadStream('/data/upload/user/photo.jpg');
          await drain(result.stream);
          await drain(repository.createPlainReadStream('/data/upload/user/photo.jpg'));
          await drain(repository.createPlainReadStream('/data/upload/user/absent')).catch(() => {});
          await pipeline(Readable.from([Buffer.from('x')]), repository.createWriteStream('/data/thumbs/w.bin'));
          await pipeline(
            Readable.from([Buffer.from('x')]),
            repository.createWriteStream('/data/linked-dir/w.bin'),
          ).catch(() => {});
        });
      }

      await settle();
      expect(openDescriptors()).toBe(before);
    });

    it('closes a stream that is destroyed half way, and one that was never read', async () => {
      writeFileSync(join(alphaRoot, 'upload/user/big.bin'), Buffer.alloc(4 * 1024 * 1024, 1));
      await settle();
      const before = openDescriptors();

      for (let round = 0; round < 20; round++) {
        const reading = asAlpha(() => repository.createPlainReadStream('/data/upload/user/big.bin'));
        await new Promise<void>((resolve) => reading.once('data', () => resolve()));
        reading.destroy();

        const untouched = asAlpha(() => repository.createPlainReadStream('/data/upload/user/big.bin'));
        untouched.destroy();

        const writing = asAlpha(() => repository.createWriteStream('/data/thumbs/half.bin'));
        writing.write(Buffer.alloc(1024));
        writing.destroy();
      }

      await settle();
      await settle();
      expect(openDescriptors()).toBe(before);
    });
  });

  describe('zip stream', () => {
    it('contains only the own tenant bytes, and skips what is missing or planted', async () => {
      symlinkSync(join(betaRoot, 'upload/user/photo.jpg'), join(alphaRoot, 'upload/user/link.jpg'));
      symlinkSync(join(betaRoot, 'upload'), join(alphaRoot, 'linked-dir'));
      const stream = asAlpha(() => repository.createZipStream());
      stream.addFile('/data/upload/user/photo.jpg', 'own.jpg');
      stream.addFile('/data/upload/user/absent.jpg', 'absent.jpg');
      stream.addFile('/data/upload/user/link.jpg', 'link.jpg');
      stream.addFile('/data/linked-dir/user/photo.jpg', 'through-dir.jpg');
      stream.addFile(join(betaRoot, 'upload/user/photo.jpg'), 'host.jpg');
      stream.addFile('/data/../beta/upload/user/photo.jpg', 'climb.jpg');
      void stream.finalize();
      const zip = await drain(stream.stream);
      const text = zip.toString('latin1');
      expect(text).toContain('alpha photo');
      expect(text).toContain('own.jpg');
      expect(text).not.toContain('beta photo');
      for (const name of ['absent.jpg', 'link.jpg', 'through-dir.jpg', 'host.jpg', 'climb.jpg']) {
        expect(text).not.toContain(name);
      }
    });

    it('uses the tenant of the moment the zip was made, not of the moment it is read', async () => {
      const zip = asAlpha(() => repository.createZipStream());
      asBeta(() => zip.addFile('/data/upload/user/photo.jpg', 'a.jpg'));
      void asBeta(() => zip.finalize());
      const bytes = await asBeta(() => drain(zip.stream));
      const text = bytes.toString('latin1');
      expect(text).toContain('alpha photo');
      expect(text).not.toContain('beta photo');
    });

    it('does not open all the files at once', async () => {
      for (let index = 0; index < 150; index++) {
        writeFileSync(join(alphaRoot, `thumbs/f${index}.bin`), `file ${index}`);
      }
      await settle();
      const before = openDescriptors();
      let peak = 0;
      const zip = asAlpha(() => repository.createZipStream());
      for (let index = 0; index < 150; index++) {
        zip.addFile(`/data/thumbs/f${index}.bin`, `f${index}.bin`);
      }
      expect(openDescriptors()).toBe(before);
      void zip.finalize();
      const sink = new Writable({
        write(_chunk, _encoding, callback) {
          peak = Math.max(peak, openDescriptors());
          callback();
        },
      });
      await pipeline(zip.stream, sink);
      expect(peak).toBeLessThan(before + 10);
      await settle();
      expect(openDescriptors()).toBe(before);
    });

    it('stops and closes everything when the reader goes away', async () => {
      for (let index = 0; index < 50; index++) {
        writeFileSync(join(alphaRoot, `thumbs/g${index}.bin`), Buffer.alloc(256 * 1024, index));
      }
      await settle();
      const before = openDescriptors();
      const zip = asAlpha(() => repository.createZipStream());
      for (let index = 0; index < 50; index++) {
        zip.addFile(`/data/thumbs/g${index}.bin`, `g${index}.bin`);
      }
      void zip.finalize();
      await new Promise<void>((resolve) => zip.stream.once('data', () => resolve()));
      zip.stream.destroy();
      await settle();
      await settle();
      expect(openDescriptors()).toBe(before);
    });
  });
});
