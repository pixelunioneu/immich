import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  appendVary,
  applySharedResponseHeaders,
  isAuthenticatedRequest,
  sharedResponseHeaders,
  splitWriteHeadHeaders,
  varyEngineHeaders,
} from 'src/tenancy/response-headers.js';

const fakeRes = (headers: Record<string, string> = {}) => {
  const store = new Map(Object.entries(headers));
  return {
    getHeader: (name: string) => store.get(name.toLowerCase()),
    setHeader: (name: string, value: string) => void store.set(name.toLowerCase(), value),
    store,
  };
};

describe('appendVary', () => {
  it('sets Host when there is no Vary', () => {
    expect(appendVary(undefined, 'Host')).toBe('Host');
  });

  it('appends to what is there', () => {
    expect(appendVary('Accept-Encoding', 'Host')).toBe('Accept-Encoding, Host');
    expect(appendVary(['Origin', 'Accept-Encoding'], 'Host')).toBe('Origin, Accept-Encoding, Host');
  });

  it('does not repeat Host, in any case', () => {
    expect(appendVary('accept-encoding, host', 'Host')).toBe('accept-encoding, host');
  });

  it('leaves * alone', () => {
    expect(appendVary('*', 'Host')).toBe('*');
  });
});

describe('isAuthenticatedRequest', () => {
  it.each([
    ['authorization', { authorization: 'Bearer x' }, '/api/a'],
    ['cookie', { cookie: 'immich_access_token=x' }, '/api/a'],
    ['api key header', { 'x-api-key': 'k' }, '/api/a'],
    ['session token header', { 'x-immich-session-token': 't' }, '/api/a'],
    ['share key header', { 'x-immich-share-key': 't' }, '/api/a'],
    ['apiKey query', {}, '/api/a?apiKey=k'],
    ['sessionKey query', {}, '/api/a?x=1&sessionKey=k'],
    ['share key query', {}, '/api/a?key=k'],
    ['share slug query', {}, '/api/a?slug=s'],
  ])('is true for %s', (_name, headers, url) => {
    expect(isAuthenticatedRequest({ headers, url })).toBe(true);
  });

  it('is false for a request with none of them', () => {
    expect(isAuthenticatedRequest({ headers: { host: 'alpha.example.test' }, url: '/api/server/config?x=1' })).toBe(
      false,
    );
    expect(isAuthenticatedRequest({ headers: {}, url: undefined })).toBe(false);
  });
});

describe('applySharedResponseHeaders', () => {
  const api = { authenticated: true, api: true };

  it('adds Vary: Host and no Cache-Control to an unauthenticated response', () => {
    const res = fakeRes({ vary: 'Accept-Encoding' });
    applySharedResponseHeaders(res, { authenticated: false, api: true }, 200);
    expect(res.store.get('vary')).toBe('Accept-Encoding, Host');
    expect(res.store.has('cache-control')).toBe(false);
  });

  it('adds private, no-cache to a successful authenticated API response without Cache-Control', () => {
    const res = fakeRes();
    applySharedResponseHeaders(res, api, 200);
    expect(res.store.get('vary')).toBe('Host');
    expect(res.store.get('cache-control')).toBe('private, no-cache');
  });

  it.each([204, 206, 301, 304, 401, 404, 500])('leaves Cache-Control alone on status %i', (status) => {
    const res = fakeRes();
    applySharedResponseHeaders(res, api, status);
    expect(res.store.has('cache-control')).toBe(false);
    expect(res.store.get('vary')).toBe('Host');
  });

  it('leaves Cache-Control alone outside the API', () => {
    const res = fakeRes();
    applySharedResponseHeaders(res, { authenticated: true, api: false }, 200);
    expect(res.store.has('cache-control')).toBe(false);
    expect(res.store.get('vary')).toBe('Host');
  });

  it('keeps the Cache-Control a route set', () => {
    const res = fakeRes({ 'cache-control': 'private, max-age=86400, no-transform' });
    applySharedResponseHeaders(res, api, 200);
    expect(res.store.get('cache-control')).toBe('private, max-age=86400, no-transform');
    expect(res.store.get('vary')).toBe('Host');
  });

  it('counts a Cache-Control passed to writeHead as the own one', () => {
    const res = fakeRes();
    applySharedResponseHeaders(res, api, 200, true);
    expect(res.store.has('cache-control')).toBe(false);
  });
});

describe('splitWriteHeadHeaders', () => {
  it('takes Vary out of an object, in any case, and sees Cache-Control', () => {
    const input = { 'content-type': 'text/plain', vary: 'Origin', 'Cache-Control': 'max-age=1' };
    const out = splitWriteHeadHeaders(input);
    expect(out.headers).toEqual({ 'content-type': 'text/plain', 'Cache-Control': 'max-age=1' });
    expect(out.vary).toEqual(['Origin']);
    expect(out.cacheControl).toBe(true);
    expect(input.vary).toBe('Origin');
  });

  it('handles a flat array and an array of pairs', () => {
    expect(splitWriteHeadHeaders(['Vary', 'Origin', 'Set-Cookie', 'a=1', 'Set-Cookie', 'b=2'])).toEqual({
      headers: ['Set-Cookie', 'a=1', 'Set-Cookie', 'b=2'],
      vary: ['Origin'],
      cacheControl: false,
    });
    expect(
      splitWriteHeadHeaders([
        ['VARY', 'Origin'],
        ['cache-control', 'no-cache'],
      ]),
    ).toEqual({ headers: [['cache-control', 'no-cache']], vary: ['Origin'], cacheControl: true });
  });

  it('passes through no headers', () => {
    expect(splitWriteHeadHeaders(undefined)).toEqual({ headers: undefined, vary: [], cacheControl: false });
  });
});

describe('varyEngineHeaders', () => {
  it('adds Host to the headers of an engine response', () => {
    const listeners: Array<(headers: Record<string, string>) => void> = [];
    varyEngineHeaders({ engine: { on: (_event, fn) => void listeners.push(fn) } });
    const [listener] = listeners;
    const headers: Record<string, string> = { vary: 'Origin' };
    listener(headers);
    expect(headers).toEqual({ vary: 'Origin, Host' });
    const bare: Record<string, string> = {};
    listener(bare);
    expect(bare).toEqual({ Vary: 'Host' });
  });
});

describe('sharedResponseHeaders on a real response', () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    server = createServer((req, res) => {
      sharedResponseHeaders(req, res);
      const url = req.url ?? '';
      if (url.startsWith('/api/own')) {
        res.setHeader('Cache-Control', 'private, max-age=60');
        res.setHeader('Vary', 'Accept-Encoding');
        res.end('own');
      } else if (url.startsWith('/api/head-object')) {
        res.setHeader('Vary', 'Accept-Encoding');
        res.writeHead(200, { 'Content-Type': 'text/plain', Vary: 'Origin' });
        res.end('head');
      } else if (url.startsWith('/api/head-reason')) {
        res.writeHead(200, 'fine', ['Content-Type', 'text/plain', 'Vary', 'Origin']);
        res.end('head');
      } else if (url.startsWith('/api/head-cc')) {
        res.writeHead(200, { 'Cache-Control': 'max-age=5' });
        res.end('head');
      } else if (url.startsWith('/api/head')) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('head');
      } else if (url.startsWith('/api/created')) {
        res.statusCode = 201;
        res.end('created');
      } else if (url.startsWith('/api/gone')) {
        res.statusCode = 404;
        res.end('gone');
      } else if (url.startsWith('/api/not-modified') || url.startsWith('/_app/immutable/')) {
        // as sirv does: before any setHeader of its own
        res.writeHead(304);
        res.end();
      } else if (url.startsWith('/static')) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('static');
      } else {
        res.end('plain');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => server.close());

  const get = (path: string, headers: Record<string, string> = {}) =>
    new Promise<Record<string, any>>((resolve, reject) => {
      request({ host: '127.0.0.1', port, path, headers }, (res) => {
        res.resume();
        res.on('end', () => resolve({ ...res.headers, status: res.statusCode }));
      })
        .on('error', reject)
        .end();
    });
  const authed = { authorization: 'Bearer x' };

  it('varies by Host on an anonymous response', async () => {
    const headers = await get('/api/x');
    expect(headers.vary).toBe('Host');
    expect(headers['cache-control']).toBeUndefined();
  });

  it('sets private, no-cache when the response is written with writeHead', async () => {
    const headers = await get('/api/head', authed);
    expect(headers['cache-control']).toBe('private, no-cache');
    expect(headers.vary).toBe('Host');
    expect(headers['content-type']).toBe('text/plain');
  });

  it('sets it on an implicit head with a status other than 200', async () => {
    const created = await get('/api/created', authed);
    expect(created['cache-control']).toBe('private, no-cache');
    const gone = await get('/api/gone', authed);
    expect(gone['cache-control']).toBeUndefined();
  });

  it('keeps own Cache-Control and appends to Vary', async () => {
    const headers = await get('/api/own', { 'x-api-key': 'k' });
    expect(headers['cache-control']).toBe('private, max-age=60');
    expect(headers.vary).toBe('Accept-Encoding, Host');
  });

  it('keeps Vary from the headers argument of writeHead (object form) and what was set before', async () => {
    const headers = await get('/api/head-object', authed);
    expect(headers.vary).toBe('Accept-Encoding, Origin, Host');
    expect(headers['content-type']).toBe('text/plain');
  });

  it('keeps Vary from the headers argument of writeHead (array form, with a reason)', async () => {
    const headers = await get('/api/head-reason');
    expect(headers.vary).toBe('Origin, Host');
    expect(headers['content-type']).toBe('text/plain');
  });

  it('does not add Cache-Control next to one passed to writeHead', async () => {
    const headers = await get('/api/head-cc', authed);
    expect(headers['cache-control']).toBe('max-age=5');
  });

  it('never touches a 304, but varies it by Host', async () => {
    for (const path of ['/api/not-modified', '/_app/immutable/chunk.js']) {
      const headers = await get(path, { ...authed, 'if-none-match': '"x"' });
      expect(headers.status).toBe(304);
      expect(headers['cache-control']).toBeUndefined();
      expect(headers.vary).toBe('Host');
    }
  });

  it('leaves a static asset without Cache-Control, with Vary: Host, even with a cookie', async () => {
    const headers = await get('/static/favicon.png', { cookie: 'immich_access_token=x' });
    expect(headers['cache-control']).toBeUndefined();
    expect(headers.vary).toBe('Host');
  });
});
