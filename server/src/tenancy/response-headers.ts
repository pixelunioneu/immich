import type { IncomingMessage, ServerResponse } from 'node:http';

/**
PixelUnion: cache headers of a shared API.

One process answers many tenants from the Host header, so the same URL gives a different answer
per tenant. A shared cache in front of it must key on the host, and must not keep what a
logged-in caller was given. Both are done here, in one place, just before the headers are written:

- every response varies by `Host` (appended to what is there: compression adds `Accept-Encoding`);
- a response to an authenticated request that sets no `Cache-Control` of its own gets `no-store`.
  Routes that set their own (thumbnails, originals, video: `private, ...`) keep it.
*/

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

/** Sets the headers on a response that has not been written yet. */
export const applySharedResponseHeaders = (
  res: { getHeader: ServerResponse['getHeader']; setHeader: (name: string, value: string) => unknown },
  authenticated: boolean,
): void => {
  res.setHeader('Vary', appendVary(res.getHeader('vary'), 'Host'));
  if (authenticated && res.getHeader('cache-control') === undefined) {
    res.setHeader('Cache-Control', 'no-store');
  }
};

/** Arranges for the headers above to be set when the response head is written, whoever writes it. */
export const sharedResponseHeaders = (req: IncomingMessage, res: ServerResponse): void => {
  const authenticated = isAuthenticatedRequest(req);
  const writeHead = res.writeHead as (...args: unknown[]) => ServerResponse;
  res.writeHead = function (this: ServerResponse, ...args: unknown[]) {
    if (!this.headersSent) {
      applySharedResponseHeaders(this, authenticated);
    }
    return writeHead.apply(this, args);
  } as typeof res.writeHead;
};
