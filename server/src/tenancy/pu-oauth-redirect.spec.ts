import { BadRequestException } from '@nestjs/common';
import { assertOwnRedirectUri } from 'src/tenancy/oauth-redirect.js';
import type { Tenant } from 'src/tenancy/tenant.js';

const alpha = { name: 'alpha', externalDomain: 'https://alpha.example.test' } as Tenant;

describe('the redirect URI of an OAuth login on a shared API', () => {
  it.each([
    'https://alpha.example.test/auth/login',
    'https://ALPHA.example.test/auth/login?x=1',
    'http://alpha.example.test/auth/login',
    'https://alpha.example.test:8443/auth/login',
    'https://alpha.example.test/api/oauth/mobile-redirect',
    'app.immich:///oauth-callback',
    'app.immich:/oauth-callback',
    'app.immich://oauth-callback?x=1',
  ])('accepts %s', (uri) => {
    expect(() => assertOwnRedirectUri(uri, alpha)).not.toThrow();
  });

  it.each([
    ['another tenant', 'https://beta.example.test/auth/login'],
    ['a host of another domain', 'https://alpha.example.test.evil.test/auth/login'],
    ['a host with the tenant as its user', 'https://alpha.example.test@beta.example.test/auth/login'],
    ['the bare domain', 'https://example.test/auth/login'],
    ['an address', 'http://127.0.0.1/auth/login'],
    ['a protocol-relative URL', '//beta.example.test/auth/login'],
    ['a path', '/auth/login'],
    ['nothing', ''],
    ['text that is no URL', 'not a url'],
    ['another app scheme', 'evil.app:///oauth-callback'],
    ['a script', 'javascript:alert(1)'],
    ['the app scheme with another path', 'app.immich:///other'],
    ['the app scheme as a user of another host', 'https://app.immich@beta.example.test/oauth-callback'],
    // Browsers read a backslash as a slash and drop tabs and newlines, a strict RFC 3986 parser does
    // not: the raw value goes to the identity provider, so it must mean one host to every reader.
    ['a backslash before an @', String.raw`http://alpha.example.test\@beta.example.test/auth/login`],
    ['a backslash as the path separator', String.raw`https://alpha.example.test\auth\login`],
    ['a tab in the host', 'https://alpha.example.test\t/auth/login'],
    ['a newline in the URL', 'https://alpha.example.test/auth/\nlogin'],
    ['a leading space', ' https://alpha.example.test/auth/login'],
    ['credentials before the own host', 'https://user:pw@alpha.example.test/auth/login'],
    ['a control character', 'https://alpha.example.test/auth/\u{1}login'],
  ])('refuses %s with a 400', (_name, uri) => {
    expect(() => assertOwnRedirectUri(uri, alpha)).toThrow(BadRequestException);
  });
});
