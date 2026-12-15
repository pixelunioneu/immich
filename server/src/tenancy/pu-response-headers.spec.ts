import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  appendVary,
  applySharedResponseHeaders,
  isAuthenticatedRequest,
  sharedResponseHeaders,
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
  it('adds Vary: Host and no Cache-Control to an unauthenticated response', () => {
    const res = fakeRes({ vary: 'Accept-Encoding' });
    applySharedResponseHeaders(res, false);
    expect(res.store.get('vary')).toBe('Accept-Encoding, Host');
    expect(res.store.has('cache-control')).toBe(false);
  });

  it('adds no-store to an authenticated response without Cache-Control', () => {
    const res = fakeRes();
    applySharedResponseHeaders(res, true);
    expect(res.store.get('vary')).toBe('Host');
    expect(res.store.get('cache-control')).toBe('no-store');
  });

  it('keeps the Cache-Control a route set', () => {
    const res = fakeRes({ 'cache-control': 'private, max-age=86400, no-transform' });
    applySharedResponseHeaders(res, true);
    expect(res.store.get('cache-control')).toBe('private, max-age=86400, no-transform');
    expect(res.store.get('vary')).toBe('Host');
  });
});

describe('sharedResponseHeaders on a real response', () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    server = createServer((req, res) => {
      sharedResponseHeaders(req, res);
      if (req.url?.startsWith('/own')) {
        res.setHeader('Cache-Control', 'private, max-age=60');
        res.setHeader('Vary', 'Accept-Encoding');
        res.end('own');
      } else if (req.url?.startsWith('/head')) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('head');
      } else {
        res.end('plain');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => server.close());

  const get = (path: string, headers: Record<string, string> = {}) =>
    new Promise<Record<string, string | string[] | undefined>>((resolve, reject) => {
      request({ host: '127.0.0.1', port, path, headers }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.headers));
      })
        .on('error', reject)
        .end();
    });

  it('varies by Host on an anonymous response', async () => {
    const headers = await get('/x');
    expect(headers.vary).toBe('Host');
    expect(headers['cache-control']).toBeUndefined();
  });

  it('sets no-store when the response is written with writeHead', async () => {
    const headers = await get('/head', { authorization: 'Bearer x' });
    expect(headers['cache-control']).toBe('no-store');
    expect(headers.vary).toBe('Host');
    expect(headers['content-type']).toBe('text/plain');
  });

  it('keeps own Cache-Control and appends to Vary', async () => {
    const headers = await get('/own', { 'x-api-key': 'k' });
    expect(headers['cache-control']).toBe('private, max-age=60');
    expect(headers.vary).toBe('Accept-Encoding, Host');
  });
});
