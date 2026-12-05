import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import z from 'zod';
import { isTenantName } from 'src/tenancy/shared-settings.js';
import type { TenantRecord } from 'src/tenancy/tenant.js';

/**
PixelUnion: where a shared API learns which tenants exist.

The interface is the seam. Today's implementation reads a file; a control-plane API or a
cluster resource can replace it without the rest of the server noticing. Whatever backs it,
`get` is called on every request and has to be cheap, and an unknown name is `undefined`,
never a guess.
*/
export interface TenantDirectory {
  get(name: string): Promise<TenantRecord | undefined>;
}

const RecordSchema = z.object({
  status: z.string().min(1),
  storageServer: z.string().min(1),
  version: z.string().min(1),
  quotaGb: z.number().nonnegative().nullable().default(null),
  idp: z.boolean().default(false),
});

const FileSchema = z.object({ tenants: z.record(z.string(), RecordSchema) });

export const parseTenantFile = (contents: string): Map<string, TenantRecord> => {
  const { tenants } = FileSchema.parse(JSON.parse(contents));
  const records = new Map<string, TenantRecord>();
  for (const [name, record] of Object.entries(tenants)) {
    if (!isTenantName(name)) {
      throw new Error(`Invalid tenant name in tenant file: ${JSON.stringify(name)}`);
    }
    records.set(name, Object.freeze({ name, ...record }));
  }
  return records;
};

/**
A JSON file: `{ "tenants": { "<name>": { "status", "storageServer", "version", "quotaGb", "idp" } } }`.

Read once at start, where a broken file stops the process, and re-read when its modification
time changes. A broken file later on is reported and the last good contents stay in use:
losing every tenant at once because of a half-written file would be the worse failure.
*/
export class FileTenantDirectory implements TenantDirectory {
  private records: Map<string, TenantRecord>;
  private loadedMtimeMs: number;
  private checkedAt = 0;
  private refreshing?: Promise<void>;

  constructor(
    private path: string,
    private options: { recheckMs?: number; onError?: (error: unknown) => void } = {},
  ) {
    this.records = parseTenantFile(readFileSync(path, 'utf8'));
    this.loadedMtimeMs = 0;
  }

  async get(name: string): Promise<TenantRecord | undefined> {
    await this.refresh();
    return this.records.get(name);
  }

  private refresh(): Promise<void> {
    const recheckMs = this.options.recheckMs ?? 1000;
    if (Date.now() - this.checkedAt < recheckMs) {
      return Promise.resolve();
    }
    // One reload at a time; everyone who arrives meanwhile waits for the same one.
    this.refreshing ??= this.reload().finally(() => {
      this.checkedAt = Date.now();
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async reload(): Promise<void> {
    try {
      const { mtimeMs } = await stat(this.path);
      if (mtimeMs === this.loadedMtimeMs) {
        return;
      }
      this.records = parseTenantFile(await readFile(this.path, 'utf8'));
      this.loadedMtimeMs = mtimeMs;
    } catch (error) {
      this.options.onError?.(error);
    }
  }
}
