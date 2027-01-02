import express, { type Request, type Response } from 'express';
import type { Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { requestTenant } from 'src/tenancy/tenant-context.js';
import { TenantRefusedError, type TenantRegistry } from 'src/tenancy/tenant-registry.js';
import { tenantMiddleware } from 'src/tenancy/tenant.middleware.js';

const run = (headers: Record<string, string>, rawHeaders: string[]) => {
  const resolve = vi.fn().mockRejectedValue(new Error('not reached'));
  const onRefused = vi.fn();
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  const next = vi.fn();
  const middleware = tenantMiddleware({
    baseDomain: 'example.test',
    registry: { resolve } as unknown as TenantRegistry,
    onRefused,
  });
  middleware(
    { method: 'GET', path: '/api/x', headers, rawHeaders } as unknown as Request,
    { status } as unknown as Response,
    next,
  );
  return { resolve, onRefused, status, next };
};

describe('tenant middleware', () => {
  it('refuses a request with two Host headers, whatever Node kept', () => {
    const { resolve, onRefused, status } = run({ host: 'alpha.example.test' }, [
      'Host',
      'alpha.example.test',
      'Accept',
      '*/*',
      'host',
      'beta.example.test',
    ]);
    expect(status).toHaveBeenCalledWith(404);
    expect(onRefused).toHaveBeenCalledWith({ tenant: null, status: 404, reason: 'no_tenant_in_host' });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('lets a request with one Host header through to the registry', () => {
    const { resolve, status } = run({ host: 'alpha.example.test' }, ['Host', 'alpha.example.test']);
    expect(status).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledWith('alpha');
  });
});

/** Raw bytes to a listening server, so that Node's own HTTP parser decides what the middleware gets. */
describe('tenant middleware behind the Node HTTP parser', () => {
  const onRefused = vi.fn();
  let server: Server;
  let port: number;

  beforeAll(async () => {
    const app = express();
    const resolve = (name: string) =>
      name === 'alpha' || name === 'beta'
        ? Promise.resolve({ name })
        : Promise.reject(new TenantRefusedError(404, 'unknown'));
    app.use(
      tenantMiddleware({ baseDomain: 'example.test', registry: { resolve } as unknown as TenantRegistry, onRefused }),
    );
    app.all('/{*splat}', (req, res) => void res.json({ tenant: requestTenant(req).name, path: req.path }));
    await new Promise<void>((done) => {
      server = app.listen(0, '127.0.0.1', () => done());
    });
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  beforeEach(() => {
    onRefused.mockClear();
  });

  const send = (target: string, headers: string[]) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1');
      let data = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => (data += chunk));
      socket.on('error', reject);
      socket.on('end', () => {
        const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(data)?.[1]);
        resolve({ status, body: data.slice(data.indexOf('\r\n\r\n') + 4) });
      });
      socket.write([`GET ${target} HTTP/1.1`, ...headers, 'Connection: close', '', ''].join('\r\n'));
    });

  it.each([
    ['two Host headers, alpha first', ['Host: alpha.example.test', 'Host: beta.example.test']],
    ['two Host headers, beta first', ['Host: beta.example.test', 'Host: alpha.example.test']],
    ['a comma-joined Host', ['Host: alpha.example.test, beta.example.test']],
  ])('refuses %s', async (_name, headers) => {
    const reply = await send('/x', headers);
    expect(reply.status).toBe(404);
    expect(onRefused).toHaveBeenCalledWith({ tenant: null, status: 404, reason: 'no_tenant_in_host' });
  });

  it.each([
    ['alpha', 'http://beta.example.test/api/users/me', '/api/users/me'],
    ['beta', 'http://alpha.example.test/x', '/x'],
  ])('takes %s from the Host header, not from the absolute request target %s', async (tenant, target, path) => {
    const reply = await send(target, [`Host: ${tenant}.example.test`]);
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual({ tenant, path });
  });

  it('does not fall back to the authority of the request target without a Host header', async () => {
    const reply = await send('http://alpha.example.test/x', []);
    expect(reply.status).toBe(400);
    expect(reply.body).not.toContain('alpha');
  });

  it('refuses an unknown Host whatever tenant the request target names', async () => {
    const reply = await send('http://alpha.example.test/x', ['Host: delta.example.test']);
    expect(reply.status).toBe(404);
    expect(onRefused).toHaveBeenCalledWith(expect.objectContaining({ tenant: 'delta', reason: 'unknown' }));
  });
});
