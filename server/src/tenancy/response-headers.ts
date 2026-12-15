import type { IncomingMessage, ServerResponse } from 'node:http';

/**
PixelUnion: cache headers of a shared API.

One process answers many tenants from the Host header, so the same URL gives a different answer
per tenant. A shared cache in front of it must key on the host, and must not keep what a
logged-in caller was given. Both are done here, in one place, just before the headers are written:

- every response varies by `Host` (appended to what is there: compression adds `Accept-Encoding`);
- a successful (2xx, not 204/206) API response to an authenticated request that sets no
  `Cache-Control` of its own gets `private, no-cache`: a shared cache must not store it, a browser
  may store it but must revalidate, so `ETag` / `Last-Modified` and 304 keep working. Routes that
  set their own (thumbnails, originals, video: `private, ...`) keep it. Static web assets and
  every 304 are left as they are: a 304 header set is merged into the stored entry by browsers.
*/

const API_PREFIX = '/api/';
const AUTHENTICATED_CACHE_CONTROL = 'private, no-cache';

const AUTH_HEADERS = [
  'authorization',
  'cookie',
  'x-api-key',
  'x-immich-user-token',
  'x-immich-session-token',
  'x-immich-share-key',
  'x-immich-share-slug',
];

/** The query parameters the application reads credentials from (`ImmichQuery`). */
const AUTH_QUERY = ['apiKey', 'sessionKey', 'key', 'slug'];

/** Whether the request carries anything the application could authenticate with. Errs on the side of yes. */
export const isAuthenticatedRequest = (req: Pick<IncomingMessage, 'headers' | 'url'>): boolean => {
  if (AUTH_HEADERS.some((name) => req.headers[name] !== undefined)) {
    return true;
  }
  const url = req.url ?? '';
  const index = url.indexOf('?');
  if (index === -1) {
    return false;
  }
  const query = new URLSearchParams(url.slice(index + 1));
  return AUTH_QUERY.some((name) => query.has(name));
};

/** Adds a token to a `Vary` value without dropping what is there; `*` stays `*`. */
export const appendVary = (existing: string | number | string[] | undefined, token: string): string => {
  const current = (Array.isArray(existing) ? existing.join(',') : String(existing ?? ''))
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (current.includes('*')) {
    return '*';
  }
  if (current.every((part) => part.toLowerCase() !== token.toLowerCase())) {
    current.push(token);
  }
  return current.join(', ');
};

/** Whether an authenticated response of this status gets `Cache-Control`: success with a body, never 304. */
const isCacheableStatus = (status: number): boolean =>
  status >= 200 && status < 300 && status !== 204 && status !== 206;

export interface SharedResponseContext {
  /** The request carries credentials. */
  authenticated: boolean;
  /** The request is for the API, not for a static web asset. */
  api: boolean;
}

/**
Sets the headers on a response that has not been written yet. `own` is the `Cache-Control` the
caller is about to pass to `writeHead` (it counts as the route's own).
*/
export const applySharedResponseHeaders = (
  res: { getHeader: ServerResponse['getHeader']; setHeader: (name: string, value: string) => unknown },
  context: SharedResponseContext | boolean,
  status = 200,
  own = false,
): void => {
  const { authenticated, api } = typeof context === 'boolean' ? { authenticated: context, api: true } : context;
  res.setHeader('Vary', appendVary(res.getHeader('vary'), 'Host'));
  if (authenticated && api && isCacheableStatus(status) && !own && res.getHeader('cache-control') === undefined) {
    res.setHeader('Cache-Control', AUTHENTICATED_CACHE_CONTROL);
  }
};

type HeaderValue = string | number | string[] | undefined;

const isName = (name: unknown, expected: string) => typeof name === 'string' && name.toLowerCase() === expected;

const text = (value: HeaderValue): string => (Array.isArray(value) ? value.join(',') : String(value ?? ''));

/**
Takes `Vary` and `Cache-Control` out of the headers argument of `writeHead` (object, flat array
or array of pairs), which would otherwise replace what is set on the response. Returns a copy
without `Vary`, the `Vary` values it held, and whether it held a `Cache-Control`.
*/
export const splitWriteHeadHeaders = (
  headers: unknown,
): { headers: unknown; vary: string[]; cacheControl: boolean } => {
  const result = { headers, vary: [] as string[], cacheControl: false };
  if (!headers || typeof headers !== 'object') {
    return result;
  }
  if (Array.isArray(headers)) {
    const pairs = headers.length > 0 && Array.isArray(headers[0]);
    const kept: unknown[] = [];
    if (pairs) {
      for (const pair of headers as unknown[][]) {
        if (isName(pair[0], 'vary')) {
          result.vary.push(text(pair[1] as HeaderValue));
          continue;
        }
        result.cacheControl ||= isName(pair[0], 'cache-control');
        kept.push(pair);
      }
    } else {
      for (let i = 0; i < headers.length; i += 2) {
        if (isName(headers[i], 'vary')) {
          result.vary.push(text(headers[i + 1] as HeaderValue));
          continue;
        }
        result.cacheControl ||= isName(headers[i], 'cache-control');
        kept.push(headers[i], headers[i + 1]);
      }
    }
    result.headers = kept;
    return result;
  }
  const kept: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (isName(name, 'vary')) {
      result.vary.push(text(value as HeaderValue));
      continue;
    }
    result.cacheControl ||= isName(name, 'cache-control');
    kept[name] = value;
  }
  result.headers = kept;
  return result;
};

/** Arranges for the headers above to be set when the response head is written, whoever writes it. */
export const sharedResponseHeaders = (req: IncomingMessage, res: ServerResponse): void => {
  const context = {
    authenticated: isAuthenticatedRequest(req),
    api: (req.url ?? '').startsWith(API_PREFIX),
  };
  const writeHead = res.writeHead as (...args: unknown[]) => ServerResponse;
  res.writeHead = function (this: ServerResponse, ...args: unknown[]) {
    if (this.headersSent) {
      return writeHead.apply(this, args);
    }
    // writeHead(status[, reason][, headers])
    const index = typeof args[1] === 'string' ? 2 : 1;
    const split = splitWriteHeadHeaders(args[index]);
    if (args[index] !== undefined && args[index] !== null) {
      args[index] = split.headers;
    }
    const status = Number(args[0] ?? this.statusCode);
    for (const vary of split.vary) {
      this.setHeader('Vary', appendVary([text(this.getHeader('vary')), vary], 'Host'));
    }
    applySharedResponseHeaders(this, context, Number.isFinite(status) ? status : this.statusCode, split.cacheControl);
    return writeHead.apply(this, args);
  } as typeof res.writeHead;
};

/** Sets `Vary: Host` on the handshake and polling responses of an engine.io (socket.io) server. */
export const varyEngineHeaders = (server: {
  engine?: { on: (event: string, listener: (...a: any[]) => void) => unknown };
}): void => {
  server.engine?.on('headers', (headers: Record<string, string>) => {
    const key = Object.keys(headers).find((name) => name.toLowerCase() === 'vary') ?? 'Vary';
    headers[key] = appendVary(headers[key], 'Host');
  });
};
