/**
PixelUnion: what a shared API writes to its log when it refuses a request.

A tenant that is not here (404, 421) is the everyday answer to a wrong or scanning host name and
stays at debug. A refusal with a 5xx means a tenant that should be served is not: that is
written as a warning, with the reason and what caused it. One tenant that is refused gets a
request from every client it has, so a warning is written once per tenant and reason in a
period, and the next one says how many were left out.
*/

export interface RefusalInfo {
  tenant: string | null;
  status: number;
  reason: string;
  error?: unknown;
}

export interface RefusalLogOptions {
  debug: (message: string) => void;
  warn: (message: string) => void;
  /** How long a tenant and reason stay quiet after a warning. */
  periodMs?: number;
  /** How many tenant and reason pairs are remembered; beyond it they share one entry. */
  maxEntries?: number;
  now?: () => number;
}

const CAUSE_LIMIT = 300;
const CAUSE_DEPTH = 4;

/** The messages of an error and of what caused it, on one line and never long. */
export const describeCause = (error: unknown): string => {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < CAUSE_DEPTH && current !== undefined && current !== null; depth++) {
    const message = current instanceof Error ? current.message : typeof current === 'string' ? current : '';
    if (message && !parts.includes(message)) {
      parts.push(message);
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  const line = parts.join(': ').replaceAll(/\s+/g, ' ').trim();
  return line.length > CAUSE_LIMIT ? `${line.slice(0, CAUSE_LIMIT)}...` : line;
};

export const createRefusalLog = ({
  debug,
  warn,
  periodMs = 60_000,
  maxEntries = 1000,
  now = Date.now,
}: RefusalLogOptions) => {
  const quiet = new Map<string, { until: number; skipped: number }>();

  return ({ tenant, status, reason, error }: RefusalInfo): void => {
    const line = `Refused request (tenant=${tenant ?? '-'}, status=${status}, reason=${reason})`;
    if (status < 500) {
      debug(line);
      return;
    }

    const time = now();
    for (const [key, entry] of quiet) {
      if (entry.until <= time && entry.skipped === 0) {
        quiet.delete(key);
      }
    }
    // The name comes from the Host header: with the directory away every name is refused with a
    // 503, so the names of a scan must not each take an entry.
    const own = `${tenant ?? '-'}\n${reason}`;
    const key = quiet.has(own) || quiet.size < maxEntries ? own : `*\n${reason}`;
    const entry = quiet.get(key);
    if (entry && entry.until > time) {
      entry.skipped++;
      return;
    }

    // The message of a refusal itself only repeats the reason; what it was caused by is the news.
    const cause = describeCause(error instanceof Error && error.name === 'TenantRefusedError' ? error.cause : error);
    const skipped = entry?.skipped ? `, and ${entry.skipped} more since the last warning` : '';
    warn(`${line}${cause ? `: ${cause}` : ''}${skipped}`);
    quiet.set(key, { until: time + periodMs, skipped: 0 });
  };
};
