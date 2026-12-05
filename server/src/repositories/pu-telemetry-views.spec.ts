import { describe, expect, it } from 'vitest';
import { TENANT_NAMING_ATTRIBUTES, metricViews } from 'src/repositories/telemetry.repository.js';

// PixelUnion: metrics never carry the tenant. On a shared API the host of a request is the tenant.
describe('metricViews', () => {
  const request = {
    'server.address': 'alpha.shared.test',
    'net.host.name': 'alpha.shared.test',
    'http.host': 'alpha.shared.test:443',
    'url.full': 'https://alpha.shared.test/api/users/me',
    'http.route': '/api/users/me',
    'http.request.method': 'GET',
    'http.response.status_code': 200,
  };

  it('is the one view it always was when the server is not shared', () => {
    const views = metricViews(false);
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ instrumentName: '*', instrumentUnit: 'ms' });
    expect(views[0].attributesProcessors).toBeUndefined();
  });

  it('takes everything that names the host off every view of a shared API', () => {
    const views = metricViews(true);
    expect(views.map((view) => view.instrumentUnit)).toEqual(['ms', 's']);

    for (const view of views) {
      expect(view.attributesProcessors).toHaveLength(1);
      const kept = view.attributesProcessors![0].process(request);
      expect(kept).toEqual({
        'http.route': '/api/users/me',
        'http.request.method': 'GET',
        'http.response.status_code': 200,
      });
      expect(JSON.stringify(kept)).not.toContain('alpha');
    }
  });

  it('keeps the histogram buckets of the duration metrics', () => {
    expect(metricViews(true)[0].aggregation).toEqual(metricViews(false)[0].aggregation);
  });

  it('names the host attributes of both generations of the HTTP conventions', () => {
    expect(TENANT_NAMING_ATTRIBUTES).toEqual(expect.arrayContaining(['server.address', 'net.host.name', 'http.host']));
  });
});
