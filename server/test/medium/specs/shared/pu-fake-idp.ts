import { SignJWT, exportJWK, generateKeyPair, type CryptoKey, type KeyObject } from 'jose';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
A fake OpenID Connect provider for the medium tests of a shared API.

One server on the loopback interface serves one issuer per tenant, at /<tenant>. Every issuer has its
own RSA key pair, its own client (`immich-<tenant>`) with its own client secret, and its own codes,
tokens and revocation log. Nothing is shared between issuers, so a token, code or key of one tenant is
only ever valid at that tenant's issuer.

This is a test double. It implements just enough of OIDC discovery, authorization code with PKCE,
token, userinfo, JWKS, revocation and signed logout tokens for the server to run its real code.
*/

type Key = { privateKey: CryptoKey | KeyObject; kid: string; jwk: Record<string, unknown> };

export interface TenantIdpOptions {
  name: string;
  clientSecret: string;
}

interface Code {
  clientId: string;
  redirectUri: string;
  codeChallenge?: string;
  nonce?: string;
  claims: UserClaims;
  sid: string;
}

export interface UserClaims {
  sub: string;
  email?: string;
  name?: string;
  preferred_username?: string;
}

export interface IdpRequestLog {
  endpoint: 'token' | 'revoke' | 'authorize' | 'userinfo' | 'jwks' | 'discovery';
  clientId?: string;
  clientSecret?: string;
  token?: string;
  redirectUri?: string;
  authOk?: boolean;
  status: number;
}

interface TenantState {
  name: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  key: Key;
  codes: Map<string, Code>;
  accessTokens: Map<string, UserClaims & { sid: string }>;
  nextUser?: UserClaims;
  log: IdpRequestLog[];
}

export interface FakeIdp {
  /** `http://127.0.0.1:<port>`; a tenant's issuer is this followed by `/<tenant>`. */
  origin: string;
  server: Server;
  /** The user the next /authorize of this tenant signs in. */
  setNextUser: (tenant: string, user: UserClaims) => void;
  issuer: (tenant: string) => string;
  clientId: (tenant: string) => string;
  logOf: (tenant: string) => IdpRequestLog[];
  clearLog: (tenant: string) => void;
  /** A logout token signed with a given tenant's key (`signer`), claiming `iss` / `aud` / `sid`. */
  logoutToken: (options: { signer: string; iss: string; aud: string; sub: string; sid?: string }) => Promise<string>;
  close: () => Promise<void>;
}

const b64url = (buffer: Buffer) => buffer.toString('base64url');

const sendJson = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => void chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

/** Client credentials from the body (client_secret_post) or from Basic auth. */
const clientCredentials = (req: IncomingMessage, form: URLSearchParams) => {
  const basic = req.headers.authorization;
  if (basic?.startsWith('Basic ')) {
    const [id, secret = ''] = Buffer.from(basic.slice(6), 'base64').toString('utf8').split(':', 2);
    return { clientId: decodeURIComponent(id), clientSecret: decodeURIComponent(secret) };
  }
  return { clientId: form.get('client_id') ?? undefined, clientSecret: form.get('client_secret') ?? undefined };
};

/** Listens on `port`, or on one the operating system picks. */
export const startFakeIdp = async (options: TenantIdpOptions[], port = 0): Promise<FakeIdp> => {
  // Known once the server listens, before which no request can arrive.
  let origin = '';
  const tenants = new Map<string, TenantState>();
  for (const { name, clientSecret } of options) {
    const { privateKey } = await generateKeyPair('RS256', { modulusLength: 2048, extractable: true });
    const kid = `kid-${name}-${randomBytes(4).toString('hex')}`;
    const jwk = { ...(await exportJWK(privateKey)), kid, alg: 'RS256', use: 'sig' };
    delete (jwk as Record<string, unknown>).d;
    tenants.set(name, {
      name,
      issuer: '',
      clientId: `immich-${name}`,
      clientSecret,
      key: { privateKey, kid, jwk },
      codes: new Map(),
      accessTokens: new Map(),
      log: [],
    });
  }

  const get = (tenant: string) => {
    const state = tenants.get(tenant);
    if (!state) {
      throw new Error(`fake idp: no issuer for tenant ${tenant}`);
    }
    return state;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', origin);
    const [, tenantName, endpoint] = url.pathname.split('/', 3);
    const state = tenants.get(tenantName);
    if (!state) {
      return sendJson(res, 404, { error: 'unknown_issuer' });
    }

    if (req.method === 'GET' && url.pathname === `/${tenantName}/.well-known/openid-configuration`) {
      state.log.push({ endpoint: 'discovery', status: 200 });
      return sendJson(res, 200, {
        issuer: state.issuer,
        authorization_endpoint: `${state.issuer}/authorize`,
        token_endpoint: `${state.issuer}/token`,
        userinfo_endpoint: `${state.issuer}/userinfo`,
        jwks_uri: `${state.issuer}/jwks`,
        revocation_endpoint: `${state.issuer}/revoke`,
        end_session_endpoint: `${state.issuer}/logout`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        scopes_supported: ['openid', 'email', 'profile'],
        claims_supported: ['sub', 'iss', 'aud', 'email', 'name', 'sid'],
      });
    }

    if (req.method === 'GET' && endpoint === 'jwks') {
      state.log.push({ endpoint: 'jwks', status: 200 });
      return sendJson(res, 200, { keys: [state.key.jwk] });
    }

    if (req.method === 'GET' && endpoint === 'authorize') {
      const clientId = url.searchParams.get('client_id');
      const redirectUri = url.searchParams.get('redirect_uri') ?? '';
      if (clientId !== state.clientId || !state.nextUser) {
        state.log.push({
          endpoint: 'authorize',
          clientId: clientId ?? undefined,
          redirectUri,
          authOk: false,
          status: 400,
        });
        return sendJson(res, 400, { error: 'unauthorized_client' });
      }
      const code = randomBytes(16).toString('hex');
      state.codes.set(code, {
        clientId,
        redirectUri,
        codeChallenge: url.searchParams.get('code_challenge') ?? undefined,
        nonce: url.searchParams.get('nonce') ?? undefined,
        claims: state.nextUser,
        sid: `sid-${tenantName}-${randomBytes(6).toString('hex')}`,
      });
      state.log.push({ endpoint: 'authorize', clientId, redirectUri, authOk: true, status: 302 });
      const target = new URL(redirectUri);
      target.searchParams.set('code', code);
      target.searchParams.set('state', url.searchParams.get('state') ?? '');
      res.writeHead(302, { location: target.href });
      return res.end();
    }

    if (req.method === 'POST' && endpoint === 'token') {
      const form = new URLSearchParams(await readBody(req));
      const { clientId, clientSecret } = clientCredentials(req, form);
      const authOk = clientId === state.clientId && clientSecret === state.clientSecret;
      const entry: IdpRequestLog = {
        endpoint: 'token',
        clientId,
        clientSecret,
        redirectUri: form.get('redirect_uri') ?? undefined,
        authOk,
        status: 0,
      };
      state.log.push(entry);
      if (!authOk) {
        entry.status = 401;
        return sendJson(res, 401, { error: 'invalid_client' });
      }
      if (form.get('grant_type') !== 'authorization_code') {
        entry.status = 400;
        return sendJson(res, 400, { error: 'unsupported_grant_type' });
      }
      const code = state.codes.get(form.get('code') ?? '');
      state.codes.delete(form.get('code') ?? '');
      if (!code || code.clientId !== clientId) {
        entry.status = 400;
        return sendJson(res, 400, { error: 'invalid_grant' });
      }
      const sentRedirect = form.get('redirect_uri');
      if (sentRedirect !== null && sentRedirect !== code.redirectUri) {
        entry.status = 400;
        return sendJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
      }
      const verifier = form.get('code_verifier');
      if (code.codeChallenge) {
        const expected = b64url(
          createHash('sha256')
            .update(verifier ?? '')
            .digest(),
        );
        if (expected !== code.codeChallenge) {
          entry.status = 400;
          return sendJson(res, 400, { error: 'invalid_grant', error_description: 'pkce mismatch' });
        }
      }

      const accessToken = `at-${tenantName}-${randomBytes(12).toString('hex')}`;
      state.accessTokens.set(accessToken, { ...code.claims, sid: code.sid });
      const idToken = await new SignJWT({
        email: code.claims.email,
        name: code.claims.name,
        preferred_username: code.claims.preferred_username,
        sid: code.sid,
        ...(code.nonce && { nonce: code.nonce }),
      })
        .setProtectedHeader({ alg: 'RS256', kid: state.key.kid })
        .setIssuer(state.issuer)
        .setAudience(state.clientId)
        .setSubject(code.claims.sub)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(state.key.privateKey);
      entry.status = 200;
      return sendJson(res, 200, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 300,
        refresh_token: `rt-${tenantName}-${randomBytes(8).toString('hex')}`,
        id_token: idToken,
      });
    }

    if (endpoint === 'userinfo') {
      const bearer = req.headers.authorization?.replace('Bearer ', '') ?? '';
      const claims = state.accessTokens.get(bearer);
      state.log.push({ endpoint: 'userinfo', status: claims ? 200 : 401 });
      if (!claims) {
        return sendJson(res, 401, { error: 'invalid_token' });
      }
      return sendJson(res, 200, { sub: claims.sub, email: claims.email, name: claims.name });
    }

    if (req.method === 'POST' && endpoint === 'revoke') {
      const form = new URLSearchParams(await readBody(req));
      const { clientId, clientSecret } = clientCredentials(req, form);
      const authOk = clientId === state.clientId && clientSecret === state.clientSecret;
      state.log.push({
        endpoint: 'revoke',
        clientId,
        clientSecret,
        token: form.get('token') ?? undefined,
        authOk,
        status: authOk ? 200 : 401,
      });
      return authOk ? res.writeHead(200).end() : sendJson(res, 401, { error: 'invalid_client' });
    }

    return sendJson(res, 404, { error: 'not_found' });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => sendJson(res, 500, { error: String(error) }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const state of tenants.values()) {
    state.issuer = `${origin}/${state.name}`;
  }

  return {
    origin,
    server,
    setNextUser: (tenant, user) => {
      get(tenant).nextUser = user;
    },
    issuer: (tenant) => get(tenant).issuer,
    clientId: (tenant) => get(tenant).clientId,
    logOf: (tenant) => [...get(tenant).log],
    clearLog: (tenant) => {
      get(tenant).log.length = 0;
    },
    logoutToken: async ({ signer, iss, aud, sub, sid = `sid-${signer}-unknown` }) => {
      const key = get(signer).key;
      const payload: Record<string, unknown> = {
        // The event name OpenID Connect defines: an identifier, not an address.
        // eslint-disable-next-line unicorn/prefer-https
        events: { 'http://schemas.openid.net/event/backchannel-logout': {} },
        sid,
      };
      return new SignJWT(payload)
        .setProtectedHeader({ alg: 'RS256', kid: key.kid })
        .setIssuer(iss)
        .setAudience(aud)
        .setSubject(sub)
        .setIssuedAt()
        .setJti(randomBytes(8).toString('hex'))
        .setExpirationTime('5m')
        .sign(key.privateKey);
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
};
