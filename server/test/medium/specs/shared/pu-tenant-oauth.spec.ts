import { sql } from 'kysely';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImmichCookie } from 'src/enum.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { TOKEN_ENCRYPTION_KEY_SECRET } from 'src/services/pixelunion-auth.service.js';
import { clearTenantConfigCache } from 'src/tenancy/config/tenant-config.js';
import { TENANT_PLACEHOLDER } from 'src/tenancy/shared-settings.js';
import { seedUser, startSharedApi, type SharedHarness, type SharedTenant } from 'test/medium/specs/shared/harness.js';
import { startFakeIdp, type FakeIdp } from 'test/medium/specs/shared/pu-fake-idp.js';

/**
OAuth/OIDC per tenant on a shared API, against a fake provider with one issuer per tenant. The oauth
section of the config template is the same for every tenant; the per-tenant parts come from `{tenant}`
and `{secret:...}`.

Not covered: the nonce and audience of a logout token, refresh token rotation and the mobile redirect
override.
*/

const ALPHA_SECRET = 'alpha-client-secret-value';
const BETA_SECRET = 'beta-client-secret-value';
const ALPHA_KEY = randomBytes(32).toString('hex');
const BETA_KEY = randomBytes(32).toString('hex');
const ALPHA_USER = '61616161-6161-4161-8161-616161616161';
const BETA_USER = '62626262-6262-4262-8262-626262626262';
const SHARED_SUB = 'oidc-shared-subject';
const ALPHA_OWNER = { sub: SHARED_SUB, email: 'a-owner@example.com', name: 'Alpha Owner' };
const BETA_OWNER = { sub: SHARED_SUB, email: 'b-owner@example.com', name: 'Beta Owner' };

/** The client authenticated, and the issuer refused the grant itself. */
const GRANT_REFUSED = [{ authOk: true, status: 400 }];

const configTemplate = (idpOrigin: string, autoRegister: boolean) => `machineLearning:
  enabled: false
oauth:
  enabled: true
  issuerUrl: ${idpOrigin}/${TENANT_PLACEHOLDER}
  clientId: immich-${TENANT_PLACEHOLDER}
  clientSecret: '{secret:oauth-client-secret}'
  scope: openid email profile
  signingAlgorithm: RS256
  profileSigningAlgorithm: none
  tokenEndpointAuthMethod: client_secret_post
  storageLabelClaim: preferred_username
  storageQuotaClaim: immich_quota
  roleClaim: immich_role
  autoRegister: ${autoRegister}
  autoLaunch: false
  buttonText: Login with OAuth
  timeout: 5000
  allowInsecureRequests: true
  defaultStorageQuota: null
  mobileOverrideEnabled: false
  mobileRedirectUri: ''
`;

/** Rewrites the config template of a running server; the next config it builds reads it. */
const writeTemplate = (directory: string, idpOrigin: string, autoRegister: boolean) => {
  writeFileSync(join(directory, 'config.yaml'), configTemplate(idpOrigin, autoRegister));
  clearTenantConfigCache();
};

const stateOf = (url: string) => new URL(url).searchParams.get('state');
const challengeOf = (url: string) => new URL(url).searchParams.get('code_challenge');

/** The same callback URL with another scheme and authority in front. */
const onPrefix = (prefix: string) => (url: string) => url.replace('http://alpha.shared.test/', () => prefix);

const cookiesOf = (headers: Record<string, string | string[] | undefined>) => {
  const raw = headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
};

const cookieFrom = (headers: Record<string, string | string[] | undefined>, name: string) => {
  const hit = cookiesOf(headers).find((cookie) => cookie.startsWith(`${name}=`));
  return hit ? decodeURIComponent(hit.slice(name.length + 1).split(';', 1)[0]) : undefined;
};

describe('shared API: OAuth login per tenant', () => {
  let harness: SharedHarness;
  let idp: FakeIdp;
  let secretsDir: string;
  let crypto: CryptoRepository;
  let alpha: SharedTenant;
  let beta: SharedTenant;

  beforeAll(async () => {
    secretsDir = mkdtempSync(join(tmpdir(), 'pu-shared-oauth-'));
    for (const [tenant, secret, key] of [
      ['alpha', ALPHA_SECRET, ALPHA_KEY],
      ['beta', BETA_SECRET, BETA_KEY],
    ] as const) {
      mkdirSync(join(secretsDir, tenant));
      writeFileSync(join(secretsDir, tenant, 'oauth-client-secret'), secret);
      writeFileSync(join(secretsDir, tenant, TOKEN_ENCRYPTION_KEY_SECRET), key);
    }
    idp = await startFakeIdp([
      { name: 'alpha', clientSecret: ALPHA_SECRET },
      { name: 'beta', clientSecret: BETA_SECRET },
    ]);
    harness = await startSharedApi({
      env: { PU_SHARED_SECRETS_DIR: secretsDir },
      configTemplate: configTemplate(idp.origin, false),
    });
    alpha = harness.tenants.alpha;
    beta = harness.tenants.beta;
    crypto = new CryptoRepository();

    // The same OIDC subject exists in both tenants, as two different accounts. Both are
    // administrators: a tenant without one registers nobody.
    for (const [tenant, id, owner] of [
      [alpha, ALPHA_USER, ALPHA_OWNER],
      [beta, BETA_USER, BETA_OWNER],
    ] as const) {
      const apiKey = randomBytes(16).toString('base64url');
      await seedUser(tenant, { id, email: owner.email, name: owner.name, apiKey, isAdmin: true });
      await new UserRepository(tenant.db).update(id, { oauthId: SHARED_SUB });
    }
  }, 300_000);

  afterAll(async () => {
    await harness?.close();
    await idp?.close();
    rmSync(secretsDir, { recursive: true, force: true });
  }, 120_000);

  /** Starts a login on `host` and returns the authorize response plus the state and verifier cookies. */
  const authorize = async (host: string, redirectUri = `http://${host}/auth/login`) => {
    const response = await harness.request({
      host,
      method: 'POST',
      path: '/api/oauth/authorize',
      body: { redirectUri },
    });
    return {
      response,
      url: response.json?.url as string,
      cookieState: cookieFrom(response.headers, ImmichCookie.OAuthState),
      cookieVerifier: cookieFrom(response.headers, ImmichCookie.OAuthCodeVerifier),
    };
  };

  /** Signs `user` in at the tenant's issuer and returns the callback URL the browser would land on. */
  const signIn = async (tenant: 'alpha' | 'beta', host: string, user: { sub: string; email: string; name: string }) => {
    idp.setNextUser(tenant, { sub: user.sub, email: user.email, name: user.name });
    const started = await authorize(host);
    const landing = await fetch(started.url, { redirect: 'manual' });
    const location = landing.headers.get('location');
    if (!location) {
      throw new Error(`no redirect from the issuer, status ${landing.status}`);
    }
    return { started, callback: new URL(location) };
  };

  const callbackOn = (host: string, url: string, state: string | undefined, codeVerifier: string | undefined) =>
    harness.request({ host, method: 'POST', path: '/api/oauth/callback', body: { url, state, codeVerifier } });

  const completeLogin = async (tenant: 'alpha' | 'beta', user: { sub: string; email: string; name: string }) => {
    const host = `${tenant}.shared.test`;
    const { started, callback } = await signIn(tenant, host, user);
    const response = await callbackOn(host, callback.href, started.cookieState, started.cookieVerifier);
    return { response, callback, started };
  };

  /** The newest session of a tenant that came from an OIDC login. */
  const latestOidcSession = async (tenant: SharedTenant) => {
    const rows = await sql<{
      id: string;
      oauthSid: string | null;
    }>`select id, "oauthSid" from session where "oauthSid" is not null order by "createdAt" desc limit 1`.execute(
      tenant.db,
    );
    return rows.rows[0];
  };

  const sessionCounts = async () => {
    const counts: string[] = [];
    for (const tenant of [alpha, beta]) {
      const result = await sql<{ n: string }>`select count(*)::text as n from session`.execute(tenant.db);
      counts.push(result.rows[0].n);
    }
    return counts;
  };

  const tokenRequests = (tenant: 'alpha' | 'beta') =>
    idp
      .logOf(tenant)
      .filter((entry) => entry.endpoint === 'token')
      .map(({ authOk, status }) => ({ authOk, status }));

  /**
  A callback refused because of its state, or by the issuer, currently answers with a server error and not
  with a 4xx. What has to hold is that it does not succeed and no session comes of it.
  */
  const expectNoLogin = async (response: { status: number; json: any }, sessionsBefore: string[]) => {
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.json?.accessToken).toBeUndefined();
    expect(await sessionCounts()).toEqual(sessionsBefore);
  };

  const usersWithSub = async (tenant: SharedTenant, sub: string) => {
    const result = await sql<{
      id: string;
      email: string;
    }>`select id, email from "user" where "oauthId" = ${sub}`.execute(tenant.db);
    return result.rows;
  };

  it('sends a login on the alpha host to the alpha issuer, with the alpha client and redirect URI', async () => {
    const { response, url } = await authorize('alpha.shared.test');
    expect(response.status).toBe(201);
    const target = new URL(url);
    expect(`${target.origin}${target.pathname}`).toBe(`${idp.issuer('alpha')}/authorize`);
    expect(target.searchParams.get('client_id')).toBe('immich-alpha');
    expect(target.searchParams.get('redirect_uri')).toBe('http://alpha.shared.test/auth/login');
    expect(target.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('sends a login on the beta host to the beta issuer, with the beta client and redirect URI', async () => {
    const { response, url } = await authorize('beta.shared.test');
    expect(response.status).toBe(201);
    const target = new URL(url);
    expect(`${target.origin}${target.pathname}`).toBe(`${idp.issuer('beta')}/authorize`);
    expect(target.searchParams.get('client_id')).toBe('immich-beta');
    expect(target.searchParams.get('redirect_uri')).toBe('http://beta.shared.test/auth/login');
  });

  it('makes a new state and PKCE verifier for every request, in either tenant', async () => {
    const a1 = await authorize('alpha.shared.test');
    const a2 = await authorize('alpha.shared.test');
    const b1 = await authorize('beta.shared.test');
    expect(stateOf(a1.url)).toBeTruthy();
    expect(new Set([stateOf(a1.url), stateOf(a2.url), stateOf(b1.url)]).size).toBe(3);
    expect(new Set([challengeOf(a1.url), challengeOf(a2.url), challengeOf(b1.url)]).size).toBe(3);
    expect(a1.cookieVerifier).toBeTruthy();
    expect(a1.cookieVerifier).not.toBe(b1.cookieVerifier);
  });

  it('refuses a redirect URI on the host of another tenant', async () => {
    const { response } = await authorize('alpha.shared.test', 'http://beta.shared.test/auth/login');
    expect(response.status).toBe(400);
  });

  it('refuses an alpha code and state replayed on the beta host', async () => {
    const { started, callback } = await signIn('alpha', 'alpha.shared.test', ALPHA_OWNER);
    const replayed = callback.href.replace('http://alpha.shared.test/', 'http://beta.shared.test/');
    const before = await sessionCounts();
    idp.clearLog('alpha');
    idp.clearLog('beta');
    const response = await callbackOn('beta.shared.test', replayed, started.cookieState, started.cookieVerifier);
    await expectNoLogin(response, before);
    // The code was issued by alpha: beta's issuer authenticates its client and refuses the grant.
    expect(tokenRequests('beta')).toEqual(GRANT_REFUSED);
    expect(tokenRequests('alpha')).toEqual([]);
  });

  it('refuses a beta login that carries the state of an alpha login', async () => {
    const alphaStart = await authorize('alpha.shared.test');
    const { started, callback } = await signIn('beta', 'beta.shared.test', BETA_OWNER);
    const before = await sessionCounts();
    idp.clearLog('beta');
    const response = await callbackOn(
      'beta.shared.test',
      callback.href,
      alphaStart.cookieState,
      started.cookieVerifier,
    );
    await expectNoLogin(response, before);
    // The state check fails before the code is ever sent to the issuer.
    expect(tokenRequests('beta')).toEqual([]);
  });

  it('signs the same subject in to the account of the host it came in on', async () => {
    const onAlpha = await completeLogin('alpha', ALPHA_OWNER);
    expect(onAlpha.response.status).toBe(201);
    expect(onAlpha.response.json.userId).toBe(ALPHA_USER);

    const onBeta = await completeLogin('beta', BETA_OWNER);
    expect(onBeta.response.status).toBe(201);
    expect(onBeta.response.json.userId).toBe(BETA_USER);

    // Each tenant still holds exactly its own user row, and nothing was created in either.
    const alphaUsers = await sql<{ id: string }>`select id from "user" where "oauthId" = ${SHARED_SUB}`.execute(
      alpha.db,
    );
    const betaUsers = await sql<{ id: string }>`select id from "user" where "oauthId" = ${SHARED_SUB}`.execute(beta.db);
    expect(alphaUsers.rows.map((row) => row.id)).toEqual([ALPHA_USER]);
    expect(betaUsers.rows.map((row) => row.id)).toEqual([BETA_USER]);
  });

  it('refuses an unknown subject and creates nothing when auto-registration is off', async () => {
    const before = await sql<{ n: string }>`select count(*)::text as n from "user"`.execute(alpha.db);
    const betaBefore = await sql<{ n: string }>`select count(*)::text as n from "user"`.execute(beta.db);
    const { response } = await completeLogin('alpha', {
      sub: 'oidc-unknown-subject',
      email: 'new@example.com',
      name: 'New',
    });
    expect(response.status).toBe(400);
    expect(response.json?.accessToken).toBeUndefined();
    const after = await sql<{ n: string }>`select count(*)::text as n from "user"`.execute(alpha.db);
    const betaAfter = await sql<{ n: string }>`select count(*)::text as n from "user"`.execute(beta.db);
    expect(after.rows[0].n).toBe(before.rows[0].n);
    expect(betaAfter.rows[0].n).toBe(betaBefore.rows[0].n);
  });

  it('stores the refresh token of an alpha session under the alpha key only', async () => {
    const { response } = await completeLogin('alpha', ALPHA_OWNER);
    expect(response.status).toBe(201);
    const rows = await sql<{
      keycloakRefreshToken: Buffer;
    }>`select "keycloakRefreshToken" from pixelunion_session_token order by "updatedAt" desc limit 1`.execute(alpha.db);
    expect(rows.rows.length).toBe(1);
    const stored = rows.rows[0].keycloakRefreshToken;

    // Positive control: alpha's own key decrypts it.
    expect(crypto.decryptAesGcm(stored, Buffer.from(ALPHA_KEY, 'hex'))).toMatch(/^rt-alpha-/);
    // Negative: beta's key must not.
    expect(() => crypto.decryptAesGcm(stored, Buffer.from(BETA_KEY, 'hex'))).toThrow();
  });

  it('revokes at the issuer with the alpha client and the alpha secret only', async () => {
    const { response } = await completeLogin('alpha', ALPHA_OWNER);
    expect(response.status).toBe(201);
    idp.clearLog('alpha');
    idp.clearLog('beta');

    const logout = await harness.request({
      host: 'alpha.shared.test',
      method: 'POST',
      path: '/api/auth/logout',
      headers: { authorization: `Bearer ${response.json.accessToken}` },
      body: {},
    });
    expect(logout.status).toBe(200);

    const revokeAlpha = idp.logOf('alpha').filter((entry) => entry.endpoint === 'revoke');
    expect(revokeAlpha.length).toBe(1);
    expect(revokeAlpha[0]).toMatchObject({ clientId: 'immich-alpha', clientSecret: ALPHA_SECRET, authOk: true });
    expect(idp.logOf('beta').filter((entry) => entry.endpoint === 'revoke')).toEqual([]);
  });

  it('does not let the beta host revoke or end an alpha session', async () => {
    const { response } = await completeLogin('alpha', ALPHA_OWNER);
    idp.clearLog('alpha');
    idp.clearLog('beta');
    const logout = await harness.request({
      host: 'beta.shared.test',
      method: 'POST',
      path: '/api/auth/logout',
      headers: { authorization: `Bearer ${response.json.accessToken}` },
      body: {},
    });
    expect(logout.status).toBe(401);
    expect(idp.logOf('alpha').filter((entry) => entry.endpoint === 'revoke')).toEqual([]);
    expect(idp.logOf('beta').filter((entry) => entry.endpoint === 'revoke')).toEqual([]);
  });

  it('keeps the alpha session on a logout token signed with the beta key', async () => {
    const { response } = await completeLogin('alpha', ALPHA_OWNER);
    const session = await latestOidcSession(alpha);
    expect(session.oauthSid).toBeTruthy();
    const forged = await idp.logoutToken({
      signer: 'beta',
      iss: idp.issuer('alpha'),
      aud: 'immich-alpha',
      sub: SHARED_SUB,
      sid: session.oauthSid!,
    });
    const result = await harness.request({
      host: 'alpha.shared.test',
      method: 'POST',
      path: '/api/oauth/backchannel-logout',
      body: { logout_token: forged },
    });
    expect(result.status).toBe(400);
    const still = await sql<{ id: string }>`select id from session where id = ${session.id}`.execute(alpha.db);
    expect(still.rows.length).toBe(1);
    expect(response.status).toBe(201);
  });

  it('keeps the alpha session on an alpha logout token sent to the beta host', async () => {
    const { response } = await completeLogin('alpha', ALPHA_OWNER);
    expect(response.status).toBe(201);
    const session = await latestOidcSession(alpha);
    const token = await idp.logoutToken({
      signer: 'alpha',
      iss: idp.issuer('alpha'),
      aud: 'immich-alpha',
      sub: SHARED_SUB,
      sid: session.oauthSid!,
    });
    idp.clearLog('beta');
    const result = await harness.request({
      host: 'beta.shared.test',
      method: 'POST',
      path: '/api/oauth/backchannel-logout',
      body: { logout_token: token },
    });
    expect(result.status).toBe(400);
    // Beta's own JWKS was fetched for this, not alpha's cached keys.
    expect(idp.logOf('beta').some((entry) => entry.endpoint === 'jwks')).toBe(true);
    const still = await sql<{ id: string }>`select id from session where id = ${session.id}`.execute(alpha.db);
    expect(still.rows.length).toBe(1);
  });

  // The control for the two refusals above: a token like theirs, signed and addressed right, does end the session.
  it('ends the alpha session on a logout token signed with the alpha key', async () => {
    const { response } = await completeLogin('alpha', ALPHA_OWNER);
    expect(response.status).toBe(201);
    const session = await latestOidcSession(alpha);
    const token = await idp.logoutToken({
      signer: 'alpha',
      iss: idp.issuer('alpha'),
      aud: 'immich-alpha',
      sub: SHARED_SUB,
      sid: session.oauthSid!,
    });
    const result = await harness.request({
      host: 'alpha.shared.test',
      method: 'POST',
      path: '/api/oauth/backchannel-logout',
      body: { logout_token: token },
    });
    expect(result.status).toBe(200);
    const still = await sql<{ id: string }>`select id from session where id = ${session.id}`.execute(alpha.db);
    expect(still.rows).toEqual([]);
  });

  /** An alpha login up to the redirect back, for a callback that is then sent differently. */
  const startAlphaLogin = () => signIn('alpha', 'alpha.shared.test', ALPHA_OWNER);

  /** Sends the callback of a fresh alpha login to `host`, with the URL as `rewrite` makes it. */
  const alphaCallback = async (host: string, rewrite: (url: string) => string) => {
    const { started, callback } = await startAlphaLogin();
    const sessionsBefore = await sessionCounts();
    idp.clearLog('alpha');
    idp.clearLog('beta');
    const url = rewrite(callback.href);
    const response = await callbackOn(host, url, started.cookieState, started.cookieVerifier);
    return { response, sessionsBefore };
  };

  it.each([
    ['rewritten to the beta host', 'http://beta.shared.test/'],
    ['with the beta host behind a userinfo', 'http://alpha.shared.test@beta.shared.test/'],
    ['with another port', 'http://alpha.shared.test:81/'],
  ])('refuses an alpha callback URL %s', async (_name, prefix) => {
    const { response, sessionsBefore } = await alphaCallback('alpha.shared.test', onPrefix(prefix));
    await expectNoLogin(response, sessionsBefore);
    // The URL no longer matches the redirect URI the code was issued for.
    expect(tokenRequests('alpha')).toEqual(GRANT_REFUSED);
    expect(tokenRequests('beta')).toEqual([]);
  });

  it('refuses an unchanged alpha callback sent to the beta host', async () => {
    const { response, sessionsBefore } = await alphaCallback('beta.shared.test', (url) => url);
    await expectNoLogin(response, sessionsBefore);
    expect(tokenRequests('beta')).toEqual(GRANT_REFUSED);
    expect(tokenRequests('alpha')).toEqual([]);
  });

  it('signs in the alpha user when the callback URL only spells the alpha host in capitals', async () => {
    const { response, sessionsBefore } = await alphaCallback(
      'alpha.shared.test',
      onPrefix('http://ALPHA.SHARED.TEST/'),
    );
    expect(response.status).toBe(201);
    expect(response.json.userId).toBe(ALPHA_USER);
    const [alphaSessions, betaSessions] = await sessionCounts();
    expect(Number(alphaSessions)).toBe(Number(sessionsBefore[0]) + 1);
    expect(betaSessions).toBe(sessionsBefore[1]);
  });

  describe('with auto-registration on', () => {
    const NEW_SUB = 'oidc-new-subject';
    const NEW_USER = { sub: NEW_SUB, email: 'new-subject@example.com', name: 'New Subject' };

    beforeAll(() => writeTemplate(harness.directory, idp.origin, true));
    afterAll(() => writeTemplate(harness.directory, idp.origin, false));

    it('creates a new subject on alpha in alpha only', async () => {
      const { response } = await completeLogin('alpha', NEW_USER);
      expect(response.status).toBe(201);
      const inAlpha = await usersWithSub(alpha, NEW_SUB);
      expect(inAlpha).toEqual([{ id: response.json.userId, email: NEW_USER.email }]);
      expect(await usersWithSub(beta, NEW_SUB)).toEqual([]);
    });

    it('creates a separate account for the same subject on beta', async () => {
      const { response } = await completeLogin('beta', NEW_USER);
      expect(response.status).toBe(201);
      const inBeta = await usersWithSub(beta, NEW_SUB);
      const inAlpha = await usersWithSub(alpha, NEW_SUB);
      expect(inBeta).toEqual([{ id: response.json.userId, email: NEW_USER.email }]);
      expect(inAlpha).toHaveLength(1);
      expect(inAlpha[0].id).not.toBe(response.json.userId);
    });

    it('links by email within one tenant only, and not over an account that is already linked', async () => {
      const otherSub = 'oidc-other-subject';
      const alphaBefore = await usersWithSub(alpha, NEW_SUB);
      const { response } = await completeLogin('beta', { ...NEW_USER, sub: otherSub });
      expect(response.status).toBe(400);
      expect(response.json?.accessToken).toBeUndefined();
      expect(await usersWithSub(beta, otherSub)).toEqual([]);
      expect(await usersWithSub(alpha, otherSub)).toEqual([]);
      expect(await usersWithSub(alpha, NEW_SUB)).toEqual(alphaBefore);
    });
  });
});
