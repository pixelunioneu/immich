import { tenantRoom, tenantUserRoom } from 'src/tenancy/events/rooms.js';

const ID = '11111111-1111-4111-8111-111111111111';

describe('room names', () => {
  it('names the tenant room and the rooms of its users and sessions', () => {
    expect(tenantRoom('alpha')).toBe('t:alpha');
    expect(tenantUserRoom('alpha', ID)).toBe(`t:alpha:${ID}`);
  });

  it('gives the same id a different room in each tenant', () => {
    expect(tenantUserRoom('alpha', ID)).not.toBe(tenantUserRoom('beta', ID));
  });

  it('never produces a bare id room', () => {
    expect(tenantRoom('alpha')).not.toBe(ID);
    expect(tenantUserRoom('alpha', ID)).not.toBe(ID);
  });

  it('cannot be made to name another tenant', () => {
    for (const tenant of ['', 'a:b', 'alpha:beta', 'Alpha', 'a b', 'alpha\n', '*']) {
      expect(() => tenantRoom(tenant)).toThrow();
      expect(() => tenantUserRoom(tenant, ID)).toThrow();
    }
    for (const id of ['beta', `beta:${ID}`, `t:beta:${ID}`, '', `${ID}:x`]) {
      expect(() => tenantUserRoom('alpha', id)).toThrow();
    }
  });
});
