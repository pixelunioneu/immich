import { createRefusalLog, describeCause } from 'src/tenancy/refusal-log.js';
import { TenantRefusedError } from 'src/tenancy/tenant-registry.js';

const setup = (options: { periodMs?: number; maxEntries?: number } = {}) => {
  const debug = vi.fn();
  const warn = vi.fn();
  let time = 1_000_000;
  const log = createRefusalLog({ debug, warn, now: () => time, ...options });
  return { debug, warn, log, advance: (ms: number) => (time += ms) };
};

describe('the log of refused requests on a shared API', () => {
  it.each([
    [404, 'unknown_tenant'],
    [404, 'no_tenant_in_host'],
    [421, 'other_cell'],
  ])('writes a %s at debug and never as a warning', (status, reason) => {
    const { debug, warn, log } = setup();

    log({ tenant: 'alpha', status, reason });

    expect(debug).toHaveBeenCalledWith(`Refused request (tenant=alpha, status=${status}, reason=${reason})`);
    expect(warn).not.toHaveBeenCalled();
  });

  it('writes a 503 as a warning, with the reason and what caused it', () => {
    const { debug, warn, log } = setup();
    const error = new TenantRefusedError(503, 'check_failed:database', {
      cause: new Error('permission denied for database "immich-tenant-alpha"'),
    });

    log({ tenant: 'alpha', status: 503, reason: error.reason, error });

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'Refused request (tenant=alpha, status=503, reason=check_failed:database): ' +
        'permission denied for database "immich-tenant-alpha"',
    );
    expect(debug).not.toHaveBeenCalled();
  });

  it('writes an error that is no refusal as a warning too', () => {
    const { warn, log } = setup();

    log({ tenant: 'alpha', status: 500, reason: 'activation_error', error: new Error('boom') });

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'Refused request (tenant=alpha, status=500, reason=activation_error): boom',
    );
  });

  it('warns once per tenant and reason in a period and then says how many it left out', () => {
    const { warn, log, advance } = setup({ periodMs: 60_000 });
    const refusal = { tenant: 'alpha', status: 503, reason: 'directory_stale' };

    for (let index = 0; index < 50; index++) {
      log(refusal);
    }
    expect(warn).toHaveBeenCalledTimes(1);

    advance(60_000);
    log(refusal);

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith(
      'Refused request (tenant=alpha, status=503, reason=directory_stale), and 49 more since the last warning',
    );
  });

  it('keeps another tenant and another reason apart', () => {
    const { warn, log } = setup();

    log({ tenant: 'alpha', status: 503, reason: 'directory_stale' });
    log({ tenant: 'beta', status: 503, reason: 'directory_stale' });
    log({ tenant: 'alpha', status: 503, reason: 'check_failed:schema' });

    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('does not remember more names than its limit, however many a scan sends', () => {
    const { warn, log } = setup({ maxEntries: 3 });

    for (let index = 0; index < 100; index++) {
      log({ tenant: `name-${index}`, status: 503, reason: 'directory_unavailable' });
    }

    // Three names of their own, then one warning for all the others together.
    expect(warn).toHaveBeenCalledTimes(4);
  });

  it('forgets a tenant that was quiet for a period', () => {
    const { warn, log, advance } = setup({ periodMs: 1000, maxEntries: 1 });

    log({ tenant: 'alpha', status: 503, reason: 'directory_stale' });
    advance(1000);
    log({ tenant: 'beta', status: 503, reason: 'directory_stale' });

    expect(warn).toHaveBeenLastCalledWith('Refused request (tenant=beta, status=503, reason=directory_stale)');
  });
});

describe('the cause of a refusal, as one line', () => {
  it('joins the messages of an error and its causes', () => {
    const error = new Error('outer', { cause: new Error('middle', { cause: new Error('inner') }) });
    expect(describeCause(error)).toBe('outer: middle: inner');
  });

  it('puts a message of several lines on one and cuts a long one', () => {
    expect(describeCause(new Error('first\n  second'))).toBe('first second');
    expect(describeCause(new Error('x'.repeat(1000)))).toHaveLength(303);
  });

  it('is empty for nothing and for what is not an error', () => {
    expect(describeCause(undefined)).toBe('');
    expect(describeCause({ password: 'secret' })).toBe('');
  });
});
