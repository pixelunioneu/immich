import { connectSharedClient, type HandshakeDeps } from 'src/tenancy/events/handshake.js';
import type { Tenant } from 'src/tenancy/tenant.js';

const setup = (rawHeaders: string[]) => {
  const join = vi.fn(() => Promise.resolve());
  const client = { request: { rawHeaders }, handshake: { headers: { host: 'alpha.example.test' } }, join } as any;
  const resolve = vi.fn((name: string) => Promise.resolve({ name } as Tenant));
  const deps: HandshakeDeps = {
    baseDomain: 'example.test',
    registry: { resolve },
    authenticate: vi.fn(() => Promise.resolve({ user: { id: '11111111-1111-4111-8111-111111111111' } })),
    onConnected: vi.fn(() => Promise.resolve()),
  };
  return { client, deps, resolve, join };
};

describe('connectSharedClient Host header rule', () => {
  it('lets a handshake with a single Host header in', async () => {
    const { client, deps, resolve } = setup(['Host', 'alpha.example.test', 'Accept', '*/*']);
    await expect(connectSharedClient(client, deps)).resolves.toEqual({ tenant: 'alpha' });
    expect(resolve).toHaveBeenCalledWith('alpha');
  });

  it.each([
    ['the same name twice', ['Host', 'alpha.example.test', 'Host', 'alpha.example.test']],
    ['two different names', ['Host', 'alpha.example.test', 'Host', 'beta.example.test']],
    ['different casing', ['Host', 'alpha.example.test', 'host', 'beta.example.test']],
  ])('refuses a handshake with two Host headers: %s', async (_label, rawHeaders) => {
    const { client, deps, resolve, join } = setup(rawHeaders);
    await expect(connectSharedClient(client, deps)).rejects.toThrow('no tenant in the Host header');
    expect(resolve).not.toHaveBeenCalled();
    expect(join).not.toHaveBeenCalled();
    expect(deps.authenticate).not.toHaveBeenCalled();
  });
});
