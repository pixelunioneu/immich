import { randomBytes } from 'node:crypto';
import { Permission, SharedLinkType } from 'src/enum.js';
import { ApiKeyRepository } from 'src/repositories/api-key.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { SharedLinkRepository } from 'src/repositories/shared-link.repository.js';
import { mediumFactory } from 'test/medium.factory.js';
import {
  hashKey,
  seedAlbum,
  seedUser,
  startSharedApi,
  type SharedHarness,
  type SharedTenant,
} from 'test/medium/specs/shared/harness.js';

/**
PixelUnion: credentials and sessions of one tenant on a shared API are worth nothing on another.

Covers cookies, session tokens and API keys presented on the wrong Host, shared links, the sync
stream and its checkpoints, logout, user update and password change. The two tenants hold
colliding ids, and where a credential exists in both it has the same value in both.
*/

const USER_ID = '51515151-5151-4151-8151-515151515151';
const EMAIL = 'auth-same@example.com';
const PASSWORD = 'pw-old';
const API_KEY = 'auth-shared-api-key';
const ALPHA_ONLY_API_KEY = 'auth-alpha-only-api-key';
const ALBUM_ID = '52525252-5252-4252-8252-525252525252';
const ASSET_ID = '53535353-5353-4353-8353-535353535353';

const SESSION_ID = '54545454-5454-4454-8454-545454545454';
const SESSION_TOKEN = 'auth-shared-session-token';
const SESSION_ID_OUT = '55555555-5555-4555-8555-555555555555';
const SESSION_TOKEN_OUT = 'auth-logout-session-token';
const SESSION_ID_UPD = '56565656-5656-4656-8656-565656565656';
const SESSION_TOKEN_UPD = 'auth-update-session-token';
const ALPHA_ONLY_SESSION_ID = '57575757-5757-4757-8757-575757575757';
const ALPHA_ONLY_TOKEN = 'auth-alpha-only-session-token';
const BETA_ONLY_SESSION_ID = '58585858-5858-4858-8858-585858585858';
const BETA_ONLY_TOKEN = 'auth-beta-only-session-token';
const SESSION_ID_CLEAR = '59595959-5959-4959-8959-595959595959';
const SESSION_TOKEN_CLEAR = 'auth-cookie-logout-session-token';

const KEY_SHARED = randomBytes(24).toString('base64url');
const KEY_ALPHA_ONLY = randomBytes(24).toString('base64url');
const KEY_PW = randomBytes(24).toString('base64url');
const SLUG_ALPHA_ONLY = 'auth-alpha-only-slug';
const PW_LINK_PASSWORD = 'pw-link-alpha';

const seedSession = (tenant: SharedTenant, id: string, token: string) =>
  new SessionRepository(tenant.db).create(mediumFactory.sessionInsert({ id, userId: USER_ID, token: hashKey(token) }));

const seedApiKey = (tenant: SharedTenant, key: string) =>
  new ApiKeyRepository(tenant.db).create({
    name: 'extra',
    key: hashKey(key),
    userId: USER_ID,
    permissions: [Permission.All],
  });

const seedSharedLink = async (
  tenant: SharedTenant,
  values: { key: string; description: string; albumId?: string; slug?: string; password?: string },
) =>
  new SharedLinkRepository(tenant.db).create({
    type: values.albumId ? SharedLinkType.Album : SharedLinkType.Individual,
    key: Buffer.from(values.key, 'base64url'),
    userId: USER_ID,
    albumId: values.albumId ?? null,
    description: values.description,
    slug: values.slug ?? null,
    // Shared link passwords are compared as plain text by SharedLinkService.login (no bcrypt).
    password: values.password ?? null,
    showExif: true,
    allowDownload: true,
    allowUpload: false,
  });

const cookieHeader = (headers: Record<string, string | string[] | undefined>) => {
  const raw = headers['set-cookie'];
  return Array.isArray(raw) ? raw : raw ? [raw] : [];
};

describe('shared API: credentials, shared links and sync across tenants', () => {
  let harness: SharedHarness;
  let crypto: CryptoRepository;

  beforeAll(async () => {
    harness = await startSharedApi();
    crypto = harness.app.get(CryptoRepository);
    const hashedPassword = await crypto.hashBcrypt(PASSWORD, 10);

    for (const name of ['alpha', 'beta']) {
      const tenant = harness.tenants[name];
      await seedUser(tenant, { id: USER_ID, email: EMAIL, name: `user-of-${name}`, apiKey: API_KEY });
      await tenant.db.updateTable('user').set({ password: hashedPassword }).where('id', '=', USER_ID).execute();
      await seedAlbum(tenant, {
        id: ALBUM_ID,
        ownerId: USER_ID,
        albumName: `holiday-${name}`,
        description: `album-of-${name}`,
      });
      await tenant.db
        .insertInto('asset')
        .values(
          mediumFactory.assetInsert({
            id: ASSET_ID,
            ownerId: USER_ID,
            originalFileName: `${name}.jpg`,
            originalPath: `/data/upload/${USER_ID}/${name}.jpg`,
          }),
        )
        .execute();
      await seedSession(tenant, SESSION_ID, SESSION_TOKEN);
      await seedSession(tenant, SESSION_ID_OUT, SESSION_TOKEN_OUT);
      await seedSession(tenant, SESSION_ID_UPD, SESSION_TOKEN_UPD);
      await seedApiKey(tenant, API_KEY);
      await seedSharedLink(tenant, { key: KEY_SHARED, description: `link-of-${name}`, albumId: ALBUM_ID });
    }

    await seedSession(harness.tenants.alpha, ALPHA_ONLY_SESSION_ID, ALPHA_ONLY_TOKEN);
    await seedSession(harness.tenants.alpha, SESSION_ID_CLEAR, SESSION_TOKEN_CLEAR);
    await seedApiKey(harness.tenants.alpha, ALPHA_ONLY_API_KEY);
    await seedSession(harness.tenants.beta, BETA_ONLY_SESSION_ID, BETA_ONLY_TOKEN);
    await seedSharedLink(harness.tenants.alpha, {
      key: KEY_ALPHA_ONLY,
      description: 'alpha-only-link',
      albumId: ALBUM_ID,
    });
    await seedSharedLink(harness.tenants.alpha, {
      key: randomBytes(24).toString('base64url'),
      description: 'alpha-slug-link',
      slug: SLUG_ALPHA_ONLY,
    });
    await seedSharedLink(harness.tenants.alpha, {
      key: KEY_PW,
      description: 'alpha-password-link',
      albumId: ALBUM_ID,
      password: PW_LINK_PASSWORD,
    });
  }, 180_000);

  afterAll(async () => {
    await harness?.close();
  });

  const get = (host: string, path: string, headers: Record<string, string> = {}) =>
    harness.request({ host: `${host}.shared.test`, path, headers });

  const channels: [string, (token: string) => { path: string; headers: Record<string, string> }][] = [
    ['x-immich-user-token header', (t) => ({ path: '/api/users/me', headers: { 'x-immich-user-token': t } })],
    ['x-immich-session-token header', (t) => ({ path: '/api/users/me', headers: { 'x-immich-session-token': t } })],
    ['Authorization Bearer', (t) => ({ path: '/api/users/me', headers: { authorization: `Bearer ${t}` } })],
    ['immich_access_token cookie', (t) => ({ path: '/api/users/me', headers: { cookie: `immich_access_token=${t}` } })],
    ['sessionKey query', (t) => ({ path: `/api/users/me?sessionKey=${t}`, headers: {} })],
  ];

  describe('cookies on alpha', () => {
    it('login sets host-only cookies (no Domain, Path=/, HttpOnly on the token, SameSite=Lax)', async () => {
      const { status, headers } = await harness.request({
        host: 'alpha.shared.test',
        method: 'POST',
        path: '/api/auth/login',
        body: { email: EMAIL, password: PASSWORD },
      });
      expect(status).toBe(201);
      const cookies = cookieHeader(headers);
      expect(cookies.length).toBeGreaterThan(0);
      for (const cookie of cookies) {
        expect(cookie.toLowerCase()).not.toContain('domain=');
        expect(cookie).toContain('Path=/');
        expect(cookie).toContain('SameSite=Lax');
      }
      const access = cookies.find((c) => c.startsWith('immich_access_token='));
      expect(access).toBeDefined();
      expect(access).toContain('HttpOnly');
    });

    it('logout clears cookies without a Domain attribute', async () => {
      const { status, headers } = await harness.request({
        host: 'alpha.shared.test',
        method: 'POST',
        path: '/api/auth/logout',
        headers: { authorization: `Bearer ${SESSION_TOKEN_CLEAR}` },
      });
      expect(status).toBe(200);
      expect(cookieHeader(headers).length).toBeGreaterThan(0);
      for (const cookie of cookieHeader(headers)) {
        expect(cookie.toLowerCase()).not.toContain('domain=');
        expect(cookie).toContain('Path=/');
      }
    });

    it('a cookie minted on alpha is refused on beta', async () => {
      const { headers } = await harness.request({
        host: 'alpha.shared.test',
        method: 'POST',
        path: '/api/auth/login',
        body: { email: EMAIL, password: PASSWORD },
      });
      const access = cookieHeader(headers).find((c) => c.startsWith('immich_access_token='));
      const token = decodeURIComponent(access!.split(';', 1)[0].slice('immich_access_token='.length));
      const onBeta = await get('beta', '/api/users/me', { cookie: `immich_access_token=${token}` });
      expect(onBeta.status).toBe(401);
      expect(onBeta.text).not.toContain('user-of-alpha');
    });
  });

  describe('credentials of one tenant presented on the other', () => {
    it.each(channels)('alpha-only session token via %s is refused on beta', async (_name, build) => {
      const { path, headers } = build(ALPHA_ONLY_TOKEN);
      const own = await get('alpha', path, headers);
      expect(own.status).toBe(200);
      const { status, text } = await get('beta', path, headers);
      expect(status).toBe(401);
      expect(text).not.toContain('user-of-alpha');
    });

    it.each(channels)('beta-only session token via %s is refused on alpha', async (_name, build) => {
      const { path, headers } = build(BETA_ONLY_TOKEN);
      const own = await get('beta', path, headers);
      expect(own.status).toBe(200);
      const { status, text } = await get('alpha', path, headers);
      expect(status).toBe(401);
      expect(text).not.toContain('user-of-beta');
    });

    it('alpha-only API key via x-api-key is refused on beta', async () => {
      const own = await get('alpha', '/api/users/me', { 'x-api-key': ALPHA_ONLY_API_KEY });
      expect(own.status).toBe(200);
      const { status, text } = await get('beta', '/api/users/me', { 'x-api-key': ALPHA_ONLY_API_KEY });
      expect(status).toBe(401);
      expect(text).not.toContain('user-of-alpha');
    });

    it('alpha-only API key via apiKey query is refused on beta', async () => {
      const own = await get('alpha', `/api/users/me?apiKey=${ALPHA_ONLY_API_KEY}`);
      expect(own.status).toBe(200);
      const { status, text } = await get('beta', `/api/users/me?apiKey=${ALPHA_ONLY_API_KEY}`);
      expect(status).toBe(401);
      expect(text).not.toContain('user-of-alpha');
    });
  });

  describe('colliding session token: each tenant answers with its own user', () => {
    it.each(channels)('via %s', async (_name, build) => {
      const alpha = build(SESSION_TOKEN);
      const beta = build(SESSION_TOKEN);
      const onAlpha = await get('alpha', alpha.path, alpha.headers);
      const onBeta = await get('beta', beta.path, beta.headers);
      expect(onAlpha.status).toBe(200);
      expect(onAlpha.json.name).toBe('user-of-alpha');
      expect(onBeta.status).toBe(200);
      expect(onBeta.json.name).toBe('user-of-beta');
    });
  });

  describe('shared links', () => {
    it('a link created on alpha works on alpha and not on beta', async () => {
      const created = await harness.request({
        host: 'alpha.shared.test',
        method: 'POST',
        path: '/api/shared-links',
        headers: { authorization: `Bearer ${SESSION_TOKEN}` },
        body: { type: 'ALBUM', albumId: ALBUM_ID, description: 'created-on-alpha' },
      });
      expect(created.status).toBe(201);
      const key: string = created.json.key;
      const onAlpha = await get('alpha', `/api/shared-links/me?key=${key}`);
      expect(onAlpha.status).toBe(200);
      expect(onAlpha.json.description).toBe('created-on-alpha');
      const onBeta = await get('beta', `/api/shared-links/me?key=${key}`);
      expect(onBeta.status).toBe(401);
      expect(onBeta.text).not.toContain('created-on-alpha');
    });

    it('alpha-only key in ?key= is refused on beta, for /shared-links/me and the album route', async () => {
      const me = await get('beta', `/api/shared-links/me?key=${KEY_ALPHA_ONLY}`);
      expect(me.status).toBe(401);
      const album = await get('beta', `/api/albums/${ALBUM_ID}?key=${KEY_ALPHA_ONLY}`);
      expect(album.status).toBe(401);
      expect(album.text).not.toContain('album-of-alpha');
      expect(album.text).not.toContain('alpha-only-link');
    });

    it('alpha-only key in x-immich-share-key header is refused on beta', async () => {
      const { status, text } = await get('beta', `/api/albums/${ALBUM_ID}`, { 'x-immich-share-key': KEY_ALPHA_ONLY });
      expect(status).toBe(401);
      expect(text).not.toContain('album-of-alpha');
    });

    it('alpha-only slug is refused on beta', async () => {
      const { status, text } = await get('beta', `/api/shared-links/me?slug=${SLUG_ALPHA_ONLY}`);
      expect(status).toBe(401);
      expect(text).not.toContain('alpha-slug-link');
    });

    it("a colliding key resolves to beta's own link on beta", async () => {
      const onBeta = await get('beta', `/api/shared-links/me?key=${KEY_SHARED}`);
      expect(onBeta.status).toBe(200);
      expect(onBeta.json.description).toBe('link-of-beta');
      const albumOnBeta = await get('beta', `/api/albums/${ALBUM_ID}?key=${KEY_SHARED}`);
      expect(albumOnBeta.status).toBe(200);
      expect(albumOnBeta.json.description).toBe('album-of-beta');
    });

    it('a password-protected link: the alpha cookie is host-only and useless on beta', async () => {
      const login = await harness.request({
        host: 'alpha.shared.test',
        method: 'POST',
        path: '/api/shared-links/login',
        headers: { 'x-immich-share-key': KEY_PW },
        body: { password: PW_LINK_PASSWORD },
      });
      expect(login.status, login.text).toBe(201);
      const cookies = cookieHeader(login.headers);
      for (const cookie of cookies) {
        expect(cookie.toLowerCase()).not.toContain('domain=');
      }
      const shareCookie = cookies.find((c) => c.startsWith('immich_shared_link_token='));
      expect(shareCookie).toBeDefined();
      const value = shareCookie!.split(';', 1)[0];
      const onBeta = await get('beta', `/api/albums/${ALBUM_ID}`, { cookie: value, 'x-immich-share-key': KEY_PW });
      expect(onBeta.status).toBe(401);
      expect(onBeta.text).not.toContain('album-of-alpha');
    });
  });

  describe('sync stream and acks', () => {
    it('POST /sync/stream on alpha returns only alpha data for colliding ids', async () => {
      const onAlpha = await harness.request({
        host: 'alpha.shared.test',
        method: 'POST',
        path: '/api/sync/stream',
        headers: { authorization: `Bearer ${SESSION_TOKEN}` },
        body: { types: ['AssetsV2', 'AlbumsV2'] },
      });
      expect(onAlpha.status, onAlpha.text.slice(0, 300)).toBe(200);
      expect(onAlpha.text).toContain('alpha.jpg');
      expect(onAlpha.text).not.toContain('beta.jpg');
      expect(onAlpha.text).not.toContain('holiday-beta');
    });

    it('POST /sync/stream on beta returns only beta data for colliding ids', async () => {
      const onBeta = await harness.request({
        host: 'beta.shared.test',
        method: 'POST',
        path: '/api/sync/stream',
        headers: { authorization: `Bearer ${SESSION_TOKEN}` },
        body: { types: ['AssetsV2', 'AlbumsV2'] },
      });
      expect(onBeta.status).toBe(200);
      expect(onBeta.text).toContain('beta.jpg');
      expect(onBeta.text).not.toContain('alpha.jpg');
      expect(onBeta.text).not.toContain('holiday-alpha');
    });

    it('an ack written on alpha does not appear in beta checkpoints', async () => {
      const ack = 'AssetV1|ack-of-alpha';
      const write = await harness.request({
        host: 'alpha.shared.test',
        method: 'POST',
        path: '/api/sync/ack',
        headers: { authorization: `Bearer ${SESSION_TOKEN}` },
        body: { acks: [ack] },
      });
      expect(write.status, write.text).toBe(204);
      const onAlpha = await get('alpha', '/api/sync/ack', { authorization: `Bearer ${SESSION_TOKEN}` });
      expect(onAlpha.text).toContain('ack-of-alpha');
      const onBeta = await get('beta', '/api/sync/ack', { authorization: `Bearer ${SESSION_TOKEN}` });
      expect(onBeta.status).toBe(200);
      expect(onBeta.text).not.toContain('ack-of-alpha');
    });
  });

  // Mutating checks last: they change rows the checks above read.
  describe('effects stay on their tenant', () => {
    it("logout on alpha does not end beta's session with the same id and token", async () => {
      const out = await harness.request({
        host: 'alpha.shared.test',
        method: 'POST',
        path: '/api/auth/logout',
        headers: { authorization: `Bearer ${SESSION_TOKEN_OUT}` },
      });
      expect(out.status).toBe(200);
      const alphaAfter = await get('alpha', '/api/users/me', { authorization: `Bearer ${SESSION_TOKEN_OUT}` });
      expect(alphaAfter.status).toBe(401);
      const betaAfter = await get('beta', '/api/users/me', { authorization: `Bearer ${SESSION_TOKEN_OUT}` });
      expect(betaAfter.status).toBe(200);
      expect(betaAfter.json.name).toBe('user-of-beta');
    });

    it('user update on alpha with a colliding user id changes only alpha', async () => {
      const update = await harness.request({
        host: 'alpha.shared.test',
        method: 'PUT',
        path: '/api/users/me',
        headers: { authorization: `Bearer ${SESSION_TOKEN_UPD}` },
        body: { name: 'renamed-on-alpha' },
      });
      expect(update.status).toBe(200);
      const betaRow = await harness.tenants.beta.db
        .selectFrom('user')
        .select('name')
        .where('id', '=', USER_ID)
        .executeTakeFirstOrThrow();
      expect(betaRow.name).toBe('user-of-beta');
      const onBeta = await get('beta', '/api/users/me', { authorization: `Bearer ${SESSION_TOKEN_UPD}` });
      expect(onBeta.json.name).toBe('user-of-beta');
    });

    it("password change on alpha does not change beta's password", async () => {
      const change = await harness.request({
        host: 'alpha.shared.test',
        method: 'POST',
        path: '/api/auth/change-password',
        headers: { authorization: `Bearer ${SESSION_TOKEN}` },
        body: { password: PASSWORD, newPassword: 'pw-new-alpha', invalidateSessions: false },
      });
      expect(change.status).toBe(200);
      const betaOld = await harness.request({
        host: 'beta.shared.test',
        method: 'POST',
        path: '/api/auth/login',
        body: { email: EMAIL, password: PASSWORD },
      });
      expect(betaOld.status).toBe(201);
      const alphaOld = await harness.request({
        host: 'alpha.shared.test',
        method: 'POST',
        path: '/api/auth/login',
        body: { email: EMAIL, password: PASSWORD },
      });
      expect(alphaOld.status).toBe(401);
    });
  });
});
