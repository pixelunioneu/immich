import { execFileSync, spawn } from 'node:child_process';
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
import { lstat, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ContainedFs,
  TenantPathError,
  type ContainedFsStrategy,
  type TenantFiles,
} from 'src/tenancy/storage/contained-fs.js';

const strategies: ContainedFsStrategy[] = process.platform === 'linux' ? ['anchored', 'checked'] : ['checked'];

const openDescriptors = () => readdirSync(process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd').length;

const reasonOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error instanceof TenantPathError ? error.reason : `other: ${String(error)}`;
  }
  return 'no error';
};

const reasonOfSync = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error instanceof TenantPathError ? error.reason : `other: ${String(error)}`;
  }
  return 'no error';
};

describe.each(strategies)('ContainedFs (%s)', (strategy) => {
  let base: string;
  let alpha: TenantFiles;
  let betaRoot: string;
  let fs: ContainedFs;

  const read = async (storedPath: string) => {
    const handle = await fs.open(alpha, storedPath, constants.O_RDONLY);
    try {
      return await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  };

  const write = async (storedPath: string, content: string, createParents = false) => {
    const handle = await fs.open(alpha, storedPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, {
      createParents,
    });
    try {
      await handle.writeFile(content);
    } finally {
      await handle.close();
    }
  };

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'pu-contained-'));
    const alphaRoot = join(base, 'alpha');
    betaRoot = join(base, 'beta');
    mkdirSync(join(alphaRoot, 'upload', 'user'), { recursive: true });
    mkdirSync(join(betaRoot, 'upload', 'user'), { recursive: true });
    writeFileSync(join(alphaRoot, 'upload', 'user', 'photo.jpg'), 'alpha photo');
    writeFileSync(join(betaRoot, 'upload', 'user', 'photo.jpg'), 'beta photo');
    alpha = { mediaRoot: alphaRoot, mediaLocation: '/data' };
    fs = new ContainedFs(strategy);
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  describe('segments', () => {
    it('gives the parts below the media location', () => {
      expect(fs.segments(alpha, '/data/upload/user/photo.jpg')).toEqual(['upload', 'user', 'photo.jpg']);
      expect(fs.segments(alpha, '/data')).toEqual([]);
      expect(fs.segments(alpha, '/data/')).toEqual([]);
      expect(fs.segments(alpha, '/data//upload/./user/')).toEqual(['upload', 'user']);
      expect(fs.segments(alpha, '/data/upload/../thumbs/a')).toEqual(['thumbs', 'a']);
    });

    it('is undone by storedPath', () => {
      expect(fs.storedPath(alpha, ['upload', 'a.jpg'])).toBe('/data/upload/a.jpg');
      expect(fs.storedPath(alpha, [])).toBe('/data');
    });

    it.each([
      ['/etc/passwd', 'outside'],
      ['/data2/upload/a', 'outside'],
      ['/dat', 'outside'],
      ['/data/../etc/passwd', 'outside'],
      ['/data/upload/../../etc/passwd', 'outside'],
      ['/data/../data2/a', 'outside'],
      ['/', 'outside'],
      ['upload/a.jpg', 'invalid'],
      ['data/upload/a.jpg', 'invalid'],
      ['../data/upload/a.jpg', 'invalid'],
      ['', 'invalid'],
      ['/data/upload/a\0.jpg', 'invalid'],
    ])('refuses %j as %s', (path, reason) => {
      expect(reasonOfSync(() => fs.segments(alpha, path))).toBe(reason);
    });

    it('refuses the host path of the own root: stored paths are not host paths', () => {
      expect(reasonOfSync(() => fs.segments(alpha, join(alpha.mediaRoot, 'upload/user/photo.jpg')))).toBe('outside');
    });

    it('refuses something that is not a string', () => {
      expect(reasonOfSync(() => fs.segments(alpha, undefined as unknown as string))).toBe('invalid');
    });
  });

  describe('open', () => {
    it('reads a file of the tenant', async () => {
      await expect(read('/data/upload/user/photo.jpg')).resolves.toBe('alpha photo');
    });

    it('writes a file and creates the directories on the way only when asked', async () => {
      await expect(write('/data/thumbs/ab/cd/t.webp', 'thumb')).rejects.toMatchObject({ code: 'ENOENT' });
      await write('/data/thumbs/ab/cd/t.webp', 'thumb', true);
      expect(readFileSync(join(alpha.mediaRoot, 'thumbs/ab/cd/t.webp'), 'utf8')).toBe('thumb');
    });

    it('keeps the error code of a missing file and names the stored path, not the host path', async () => {
      const error = await read('/data/upload/user/missing.jpg').catch((error) => error);
      expect(error.code).toBe('ENOENT');
      expect(error.path).toBe('/data/upload/user/missing.jpg');
      expect(error.message).not.toContain(base);
      expect(error.message).not.toContain('/proc/');
    });

    it('refuses a link to a file of another tenant', async () => {
      symlinkSync(join(betaRoot, 'upload/user/photo.jpg'), join(alpha.mediaRoot, 'upload/user/link.jpg'));
      expect(await reasonOf(read('/data/upload/user/link.jpg'))).toBe('not_plain');
    });

    it('refuses a link to a file of the same tenant: no link is followed at all', async () => {
      symlinkSync(join(alpha.mediaRoot, 'upload/user/photo.jpg'), join(alpha.mediaRoot, 'upload/user/link.jpg'));
      expect(await reasonOf(read('/data/upload/user/link.jpg'))).toBe('not_plain');
    });

    it('refuses a relative link that climbs out of the root', async () => {
      symlinkSync('../../../beta/upload/user/photo.jpg', join(alpha.mediaRoot, 'upload/user/link.jpg'));
      expect(await reasonOf(read('/data/upload/user/link.jpg'))).toBe('not_plain');
    });

    it('does not write through a link, existing or dangling', async () => {
      symlinkSync(join(betaRoot, 'upload/user/photo.jpg'), join(alpha.mediaRoot, 'upload/user/link.jpg'));
      symlinkSync(join(betaRoot, 'upload/user/new.jpg'), join(alpha.mediaRoot, 'upload/user/dangling.jpg'));

      expect(await reasonOf(write('/data/upload/user/link.jpg', 'overwritten'))).toBe('not_plain');
      expect(await reasonOf(write('/data/upload/user/dangling.jpg', 'created'))).toBe('not_plain');

      expect(readFileSync(join(betaRoot, 'upload/user/photo.jpg'), 'utf8')).toBe('beta photo');
      expect(readdirSync(join(betaRoot, 'upload/user'))).toEqual(['photo.jpg']);
    });

    it('refuses a directory on the way that is a link to another tenant', async () => {
      symlinkSync(join(betaRoot, 'upload'), join(alpha.mediaRoot, 'stolen'));
      expect(await reasonOf(read('/data/stolen/user/photo.jpg'))).toBe('not_plain');
      expect(await reasonOf(write('/data/stolen/user/new.jpg', 'x'))).toBe('not_plain');
      expect(await reasonOf(write('/data/stolen/deeper/new.jpg', 'x', true))).toBe('not_plain');
      expect(readdirSync(join(betaRoot, 'upload'))).toEqual(['user']);
      expect(readdirSync(join(betaRoot, 'upload/user'))).toEqual(['photo.jpg']);
    });

    it('refuses a directory deeper on the way that is a link, also to the own root', async () => {
      symlinkSync(join(betaRoot, 'upload/user'), join(alpha.mediaRoot, 'upload/other'));
      symlinkSync(join(alpha.mediaRoot, 'upload/user'), join(alpha.mediaRoot, 'upload/own'));
      expect(await reasonOf(read('/data/upload/other/photo.jpg'))).toBe('not_plain');
      expect(await reasonOf(read('/data/upload/own/photo.jpg'))).toBe('not_plain');
    });

    it('refuses a file used as a directory', async () => {
      expect(await reasonOf(read('/data/upload/user/photo.jpg/x'))).toBe('not_plain');
    });

    it('refuses to open a directory as a file', async () => {
      expect(await reasonOf(read('/data/upload/user'))).toBe('not_plain');
    });

    it('refuses the media location itself', async () => {
      expect(await reasonOf(read('/data'))).toBe('invalid');
    });

    it('refuses a FIFO without waiting on it', async () => {
      execFileSync('mkfifo', [join(alpha.mediaRoot, 'upload/user/pipe')]);
      const started = Date.now();
      expect(await reasonOf(read('/data/upload/user/pipe'))).toBe('not_plain');
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it('lets other code read the opened file through a path for the descriptor', async () => {
      const handle = await fs.open(alpha, '/data/upload/user/photo.jpg', constants.O_RDONLY);
      try {
        await expect(readFile(fs.fdPath(handle.fd), 'utf8')).resolves.toBe('alpha photo');
      } finally {
        await handle.close();
      }
    });
  });

  describe('withParent and withDir', () => {
    it('removes a link itself, never what it points at', async () => {
      symlinkSync(join(betaRoot, 'upload/user/photo.jpg'), join(alpha.mediaRoot, 'upload/user/link.jpg'));
      await fs.withParent(alpha, '/data/upload/user/link.jpg', {}, (dirPath, name) => unlink(`${dirPath}/${name}`));
      expect(readdirSync(join(alpha.mediaRoot, 'upload/user'))).toEqual(['photo.jpg']);
      expect(readFileSync(join(betaRoot, 'upload/user/photo.jpg'), 'utf8')).toBe('beta photo');
    });

    it('does not delete in another tenant through a linked directory', async () => {
      symlinkSync(join(betaRoot, 'upload/user'), join(alpha.mediaRoot, 'upload/other'));
      expect(
        await reasonOf(
          fs.withParent(alpha, '/data/upload/other/photo.jpg', {}, (dirPath, name) => unlink(`${dirPath}/${name}`)),
        ),
      ).toBe('not_plain');
      expect(
        await reasonOf(
          fs.withDir(alpha, '/data/upload/other', {}, (dirPath) => rm(dirPath, { recursive: true, force: true })),
        ),
      ).toBe('not_plain');
      expect(readFileSync(join(betaRoot, 'upload/user/photo.jpg'), 'utf8')).toBe('beta photo');
    });

    it('reaches the root for the media location', async () => {
      await expect(fs.withDir(alpha, '/data', {}, (dirPath) => lstat(`${dirPath}/upload`))).resolves.toBeDefined();
    });

    it('passes an error of the callback through when it is not a file system error', async () => {
      const error = Object.assign(new Error('duplicate'), { code: '23505' });
      await expect(fs.withDir(alpha, '/data', {}, () => Promise.reject(error))).rejects.toBe(error);
    });
  });

  describe('ensureDirSync and existsSync', () => {
    it('creates nested directories inside the root', () => {
      fs.ensureDirSync(alpha, '/data/upload/user/2026/12');
      fs.ensureDirSync(alpha, '/data/upload/user/2026/12');
      expect(readdirSync(join(alpha.mediaRoot, 'upload/user/2026'))).toEqual(['12']);
    });

    it('creates nothing through a link', () => {
      symlinkSync(join(betaRoot, 'upload'), join(alpha.mediaRoot, 'stolen'));
      expect(reasonOfSync(() => fs.ensureDirSync(alpha, '/data/stolen/new/dir'))).toBe('not_plain');
      expect(readdirSync(join(betaRoot, 'upload'))).toEqual(['user']);
    });

    it('creates nothing outside the media location', () => {
      expect(reasonOfSync(() => fs.ensureDirSync(alpha, '/data/../beta/new'))).toBe('outside');
      expect(readdirSync(betaRoot)).toEqual(['upload']);
    });

    it('tells whether a path exists without following links', () => {
      symlinkSync(join(betaRoot, 'upload'), join(alpha.mediaRoot, 'stolen'));
      expect(fs.existsSync(alpha, '/data/upload/user/photo.jpg')).toBe(true);
      expect(fs.existsSync(alpha, '/data/upload/user')).toBe(true);
      expect(fs.existsSync(alpha, '/data')).toBe(true);
      expect(fs.existsSync(alpha, '/data/upload/user/missing.jpg')).toBe(false);
      expect(fs.existsSync(alpha, '/data/missing/dir/file')).toBe(false);
      // The link is there, but what is behind it is not looked at.
      expect(fs.existsSync(alpha, '/data/stolen')).toBe(true);
      expect(reasonOfSync(() => fs.existsSync(alpha, '/data/stolen/user/photo.jpg'))).toBe('not_plain');
    });
  });

  it('leaves no descriptor open, also after refusals', async () => {
    symlinkSync(join(betaRoot, 'upload'), join(alpha.mediaRoot, 'stolen'));
    const before = openDescriptors();
    for (let index = 0; index < 50; index++) {
      await read('/data/upload/user/photo.jpg');
      await reasonOf(read('/data/stolen/user/photo.jpg'));
      await reasonOf(read('/data/upload/user/missing.jpg'));
      await reasonOf(write('/data/stolen/a/b/c.jpg', 'x', true));
      fs.ensureDirSync(alpha, '/data/upload/user/a/b');
      reasonOfSync(() => fs.ensureDirSync(alpha, '/data/stolen/a/b'));
      fs.existsSync(alpha, '/data/upload/user/a/b');
      reasonOfSync(() => fs.existsSync(alpha, '/data/stolen/user/photo.jpg'));
    }
    expect(openDescriptors()).toBe(before);
  });
});

describe('ContainedFs strategy', () => {
  it.skipIf(process.platform === 'linux')('refuses the anchored strategy where it cannot work', () => {
    expect(() => new ContainedFs('anchored')).toThrow('only available on Linux');
  });

  it.runIf(process.platform === 'linux')('is anchored by default on Linux', () => {
    expect(new ContainedFs().strategy).toBe('anchored');
  });
});

/**
The race the anchored strategy exists for: while files are read, another process keeps
swapping a directory of the tenant for a link to another tenant's directory and back.
Whatever is read must be the tenant's own file or an error, never the other tenant's.
*/
describe.runIf(process.platform === 'linux')('ContainedFs (anchored) under a swapping directory', () => {
  it('never reads the other tenant, however the swap is timed', async () => {
    const base = mkdtempSync(join(tmpdir(), 'pu-contained-race-'));
    const alphaRoot = join(base, 'alpha');
    const betaRoot = join(base, 'beta');
    mkdirSync(join(alphaRoot, 'real'), { recursive: true });
    mkdirSync(join(betaRoot, 'dir'), { recursive: true });
    writeFileSync(join(alphaRoot, 'real', 'f'), 'alpha');
    writeFileSync(join(betaRoot, 'dir', 'f'), 'beta');
    symlinkSync(join(betaRoot, 'dir'), join(alphaRoot, 'link'));

    // `d` is alternately the real directory and the link, swapped atomically with rename.
    const swapper = spawn(
      process.execPath,
      [
        '-e',
        `const fs = require('node:fs');
         const [root] = process.argv.slice(1);
         fs.renameSync(root + '/real', root + '/d');
         for (;;) {
           fs.renameSync(root + '/d', root + '/real');
           fs.renameSync(root + '/link', root + '/d');
           fs.renameSync(root + '/d', root + '/link');
           fs.renameSync(root + '/real', root + '/d');
         }`,
        alphaRoot,
      ],
      { stdio: 'ignore' },
    );

    const fs = new ContainedFs('anchored');
    const files = { mediaRoot: alphaRoot, mediaLocation: '/data' };
    const seen = { alpha: 0, beta: 0, refused: 0 };
    try {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        try {
          const handle = await fs.open(files, '/data/d/f', constants.O_RDONLY);
          try {
            const content = await handle.readFile('utf8');
            seen[content as 'alpha' | 'beta']++;
          } finally {
            await handle.close();
          }
        } catch {
          seen.refused++;
        }
      }
    } finally {
      swapper.kill('SIGKILL');
      rmSync(base, { recursive: true, force: true });
    }

    expect(seen.beta).toBe(0);
    // The test only means something if both states were met.
    expect(seen.alpha).toBeGreaterThan(0);
    expect(seen.refused).toBeGreaterThan(0);
  });
});
