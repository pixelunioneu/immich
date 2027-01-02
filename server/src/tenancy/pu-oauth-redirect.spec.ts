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
    'app.immich:////oauth-callback',
    'app.immich:///oauth-callback?redirect=https://beta.example.test/',
    'app.immich:///oauth-callback#https://beta.example.test/',
    'https://alpha.example.test/auth/login?r=https://beta.example.test/',
    'https://alpha.example.test/auth/login#https://beta.example.test/',
    'https://alpha.example.test#@beta.example.test/',
    'https://alpha.example.test/@beta.example.test/',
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
    ['a percent-encoded letter of another tenant', 'https://%62eta.example.test/auth/login'],
    ['percent-encoded dots of another tenant', 'https://beta%2eexample%2etest/auth/login'],
    ['a percent-encoded @ between two hosts', 'https://alpha.example.test%40beta.example.test/auth/login'],
    ['percent-encoded slashes before an @', 'https://alpha.example.test%2f%2f@beta.example.test/auth/login'],
    ['ideographic full stops in another tenant', 'https://beta\u{3002}example\u{3002}test/auth/login'],
    ['fullwidth letters of another tenant', 'https://\u{FF42}\u{FF45}\u{FF54}\u{FF41}.example.test/auth/login'],
    ['another tenant with a trailing dot', 'https://beta.example.test./auth/login'],
    ['the own host with a trailing dot', 'https://alpha.example.test./auth/login'],
    ['another tenant below the own host name', 'https://alpha.example.test.beta.example.test/auth/login'],
    ['the app scheme with another tenant as its host', 'app.immich://beta.example.test/oauth-callback'],
    ['the app scheme with another tenant after an @', 'app.immich://oauth-callback@beta.example.test/'],
    ['the app scheme with a path behind the callback', 'app.immich:///oauth-callback/../../x'],
    ['the app scheme with a longer callback name', 'app.immich:///oauth-callbackX'],
    ['the app scheme in capitals', 'APP.IMMICH:///oauth-callback'],
    ['another tenant with the app callback in its query', 'https://beta.example.test/?u=app.immich:///oauth-callback'],
    ['another tenant with the app callback in its fragment', 'https://beta.example.test/#app.immich:///oauth-callback'],
  ])('refuses %s with a 400', (_name, uri) => {
    expect(() => assertOwnRedirectUri(uri, alpha)).toThrow(BadRequestException);
  });
});
