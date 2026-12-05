import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { mediumFactory } from 'test/medium.factory.js';
import { hashKey, seedAlbum, seedUser, startSharedApi, type SharedHarness } from 'test/medium/specs/shared/harness.js';

const USER_ID = '3fe388e4-2078-44d7-b36c-39d9dee3a657';
const ALBUM_ID = '7b0b1bbd-2bd0-4b07-9c2e-6f4f4f9de0a0';
const SESSION_ID = '0f3f8a5e-58c1-4b6e-8d3e-6a2f0c1d9b77';
const API_KEY = 'shared-sweep-api-key';
const SESSION_TOKEN = 'shared-sweep-session-token';

/**
Every GET route of the API that takes no path parameter, asked as an admin of each tenant.
Both tenants hold the same user id, email, API key, session token and album id, and differ
only in a marker in their names. No answer to one tenant may carry the other's marker, and no
route may fail because it reached for something a shared process does not have.

The list comes from the OpenAPI document, so a route upstream adds is swept without anyone
remembering to add it here.
*/
const spec = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../../../open-api/immich-openapi-specs.json'), 'utf8'),
) as { paths: Record<string, Record<string, unknown>> };

const routes = Object.entries(spec.paths)
  .filter(([path, methods]) => 'get' in methods && !path.includes('{'))
  .map(([path]) => `/api${path}`)
  .toSorted();

/** Routes that are allowed to answer with a server error in shared mode, each with its reason. */
const EXPECTED_FAILURES: Record<string, string> = {};

const other = (name: string) => (name === 'alpha' ? 'beta' : 'alpha');

describe('shared API: sweep of all parameterless GET routes', () => {
  let harness: SharedHarness;

  beforeAll(async () => {
    harness = await startSharedApi({ valkey: true });
    for (const name of ['alpha', 'beta']) {
      const tenant = harness.tenants[name];
      await seedUser(tenant, {
        id: USER_ID,
        email: 'same@example.com',
        name: `user-of-${name}`,
        apiKey: API_KEY,
        isAdmin: true,
      });
      await seedAlbum(tenant, {
        id: ALBUM_ID,
        ownerId: USER_ID,
        albumName: 'Holiday',
        description: `album-of-${name}`,
      });
      await new SessionRepository(tenant.db).create(
        mediumFactory.sessionInsert({ id: SESSION_ID, userId: USER_ID, token: hashKey(SESSION_TOKEN) }),
      );
    }
  }, 180_000);

  afterAll(async () => {
    await harness?.close();
  });

  const ask = async (name: string, path: string) => {
    const { text } = await harness.request({ host: `${name}.shared.test`, path, headers: { 'x-api-key': API_KEY } });
    return text.includes(`of-${other(name)}`) ? `${name} ${path}` : null;
  };

  it('finds routes to sweep', () => {
    expect(routes.length).toBeGreaterThan(50);
  });

  it.each(['alpha', 'beta'])(
    'gives %s nothing of the other tenant and no server error',
    async (name) => {
      const failures: string[] = [];
      const leaks: string[] = [];
      for (const path of routes) {
        const { status, text } = await harness.request({
          host: `${name}.shared.test`,
          path,
          headers: { 'x-api-key': API_KEY },
        });
        if (text.includes(`of-${other(name)}`)) {
          leaks.push(path);
        }
        if (status >= 500 && !(path in EXPECTED_FAILURES)) {
          failures.push(`${status} ${path}`);
        }
      }
      expect(leaks).toEqual([]);
      expect(failures).toEqual([]);
    },
    120_000,
  );

  it('keeps the tenants apart when the whole sweep runs for both at once', async () => {
    const results = await Promise.all(routes.flatMap((path) => [ask('alpha', path), ask('beta', path)]));
    expect(results.filter(Boolean)).toEqual([]);
  }, 120_000);

  it.each(['alpha', 'beta'])('signs %s in with the session token both tenants share', async (name) => {
    const variants: Array<Record<string, string>> = [
      { authorization: `Bearer ${SESSION_TOKEN}` },
      { cookie: `immich_access_token=${SESSION_TOKEN}` },
    ];
    for (const headers of variants) {
      const { status, json } = await harness.request({ host: `${name}.shared.test`, path: '/api/users/me', headers });
      expect(status).toBe(200);
      expect(json).toMatchObject({ id: USER_ID, name: `user-of-${name}` });
    }
  });

  it('answers a session of one tenant only with that tenant, also on one connection', async () => {
    const agent = harness.keepAliveAgent();
    for (let index = 0; index < 40; index++) {
      const name = index % 2 === 0 ? 'alpha' : 'beta';
      const { json } = await harness.request({
        host: `${name}.shared.test`,
        path: '/api/users/me',
        headers: { authorization: `Bearer ${SESSION_TOKEN}` },
        agent,
      });
      expect(json).toMatchObject({ name: `user-of-${name}` });
    }
  });
});
