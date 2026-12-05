import { trace } from '@opentelemetry/api';
import * as Sentry from '@sentry/node';

/**
PixelUnion: where the tenant of a request is written down for whoever debugs it later.

- On the active trace span, as an attribute.
- On error reports, as a tag, when error reporting is on.
- In log lines (`tenant=<name>`), which the logging repository does itself.

Never on a metric: a label per tenant is a time series per tenant, and metrics are read by
more people than logs are. The HTTP metrics take their labels from the request, not from the
span, so the attribute set here does not end up on them.
*/
export const TENANT_ATTRIBUTE = 'pu.tenant';

export const withTenantAttributes = <T>(tenant: string, fn: () => T): T => {
  trace.getActiveSpan()?.setAttribute(TENANT_ATTRIBUTE, tenant);

  if (!Sentry.getClient()) {
    return fn();
  }
  // A scope of its own for this request, so the tag can never stay behind for the next one.
  return Sentry.withIsolationScope((scope) => {
    scope.setTag(TENANT_ATTRIBUTE, tenant);
    return fn();
  });
};
