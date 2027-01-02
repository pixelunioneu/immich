import { Redis } from 'ioredis';
import { sql } from 'kysely';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AssetEditAction } from 'src/dtos/editing.dto.js';
import { PersonUserRole } from 'src/dtos/person.dto.js';
import { AlbumUserRole, AssetFileType, AssetType } from 'src/enum.js';
import { SessionRepository } from 'src/repositories/session.repository.js';
import { mediumFactory } from 'test/medium.factory.js';
import {
  hashKey,
  seedUser,
  startSharedApi,
  type SharedHarness,
  type SharedTenant,
} from 'test/medium/specs/shared/harness.js';

/**
PixelUnion: no route of a shared API may be steered to another tenant by an id.

The list of routes comes from the OpenAPI document, so a route upstream adds is swept without
anyone remembering to add it here. Both tenants hold rows with the same ids, with markers
`of-alpha` / `of-beta` in names and different bytes in files at the same stored paths. beta
also holds rows that only exist there, owned by the same user id as alpha's admin, so that an
ownership check would not hide a misrouted query.

Every route that takes assets, albums, people and the like is asked twice, on alpha's host with
alpha's admin key: an attack with beta-only ids in every id slot (path, query, body), and a
control with the ids both tenants hold. Around each call beta is compared in every place: its
database, its media directory and its queue keys. The control is what gives the attack its
meaning: a route that fails for alpha's own ids would also "refuse" beta's for the wrong
reason. A route whose control does not answer 2xx with alpha's data is therefore a failure,
unless it is listed in UNPROVEN with the reason.

All other routes (accounts, server, administration) are asked once with beta's ids. Their
answers may not carry anything of beta, and beta's database stays as it was.
*/

const ALPHA = 'alpha';
const BETA = 'beta';
const ALPHA_KEY = 'route-sweep-alpha-key';
const BETA_ONLY_KEY = 'route-sweep-beta-only-key';
const SPEC_FILE = join(import.meta.dirname, '../../../../../open-api/immich-openapi-specs.json');
const AREAS =
  /^\/(assets|albums|people|faces|stacks|tags|memories|trash|timeline|search|map|duplicates|download|view)(\/|$)/;

type Entity =
  'ASSET' | 'ASSET2' | 'ALBUM' | 'PERSON' | 'PERSON2' | 'MEMBER' | 'FACE' | 'STACK' | 'TAG' | 'MEMORY' | 'USER';
type IdSet = Record<Entity | 'THUMB' | 'PREVIEW', string>;
const QUEUE = 'thumbnailGeneration';
const BETA_SESSION = 'c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0';

/** Colliding ids: the same in both tenants. The owner is alpha's admin (USER). */
const COL: IdSet = {
  USER: '11111111-1111-4111-8111-111111111111',
  ASSET: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  ASSET2: 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2',
  ALBUM: '22222222-2222-4222-8222-222222222222',
  PERSON: '44444444-4444-4444-8444-444444444444',
  PERSON2: '4a4a4a4a-4a4a-4a4a-8a4a-4a4a4a4a4a4a',
  MEMBER: '99999999-9999-4999-8999-999999999999',
  FACE: '55555555-5555-4555-8555-555555555555',
  STACK: '66666666-6666-4666-8666-666666666666',
  TAG: '77777777-7777-4777-8777-777777777777',
  MEMORY: '88888888-8888-4888-8888-888888888888',
  THUMB: 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1',
  PREVIEW: 'e3e3e3e3-e3e3-4e3e-8e3e-e3e3e3e3e3e3',
};

/** Beta-only ids: they exist in beta's database and nowhere else. */
const BETA_ONLY: IdSet = {
  USER: 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1',
  ASSET: 'c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2',
  ASSET2: 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3',
  ALBUM: 'c4c4c4c4-c4c4-4c4c-8c4c-c4c4c4c4c4c4',
  PERSON: 'c5c5c5c5-c5c5-4c5c-8c5c-c5c5c5c5c5c5',
  PERSON2: 'cacacaca-caca-4aca-8aca-cacacacacaca',
  // The member of the beta-only album is the beta-only user itself.
  MEMBER: 'c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1',
  FACE: 'c6c6c6c6-c6c6-4c6c-8c6c-c6c6c6c6c6c6',
  STACK: 'c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7',
  TAG: 'c8c8c8c8-c8c8-4c8c-8c8c-c8c8c8c8c8c8',
  MEMORY: 'c9c9c9c9-c9c9-4c9c-8c9c-c9c9c9c9c9c9',
  THUMB: 'e2e2e2e2-e2e2-4e2e-8e2e-e2e2e2e2e2e2',
  PREVIEW: 'e4e4e4e4-e4e4-4e4e-8e4e-e4e4e4e4e4e4',
};

const METADATA_KEY = 'sweep';

const assetPath = (owner: string, id: string) => `/data/upload/${owner}/${id.slice(0, 2)}/${id.slice(2, 4)}/${id}.jpg`;

const BETA_MARKERS = ['of-beta', 'BETA-'];
const ALPHA_MARKERS = ['of-alpha', 'ALPHA-'];

// Routes whose answer depends on the machine. reverse-geocode needs the geodata files of the
// server image, and without them it answers 500 for any input. The leak checks still run.
const NEEDS_GEODATA = new Set(['GET /map/reverse-geocode']);

// Requests that cannot be generated from the schema: it does not say which ids must differ, which
// filters contradict each other, or what a name or folder of the seeded data is.
const OVERRIDES: Record<string, (ids: IdSet) => { path?: string; body?: unknown }> = {
  'PUT /albums/{id}/user/{userId}': (ids) => ({ path: `/albums/${ids.ALBUM}/user/${ids.MEMBER}` }),
  'DELETE /albums/{id}/user/{userId}': (ids) => ({ path: `/albums/${ids.ALBUM}/user/${ids.MEMBER}` }),
  'GET /assets/{id}/video/playback': (ids) => ({ path: `/assets/${ids.ASSET2}/video/playback` }),
  'DELETE /duplicates': (ids) => ({ body: { ids: [ids.ASSET] } }),
  'PUT /people/users': (ids) => ({
    body: { personIds: [ids.PERSON], sharedWithIds: [ids.MEMBER], role: PersonUserRole.Read },
  }),
  'PUT /assets/copy': (ids) => ({ body: { sourceId: ids.ASSET, targetId: ids.ASSET2 } }),
  'DELETE /assets/metadata': (ids) => ({ body: { items: [{ assetId: ids.ASSET, key: METADATA_KEY }] } }),
  'POST /duplicates/resolve': (ids) => ({
    body: { groups: [{ duplicateId: ids.ASSET, keepAssetIds: [ids.ASSET], trashAssetIds: [ids.ASSET2] }] },
  }),
  'PUT /faces/{id}': (ids) => ({ path: `/faces/${ids.PERSON2}`, body: { id: ids.FACE } }),
  'PUT /memories/{id}': () => ({ body: { isSaved: true } }),
  'GET /people': (ids) => ({ path: `/people?closestPersonId=${ids.PERSON}&withHidden=true` }),
  'POST /people/{id}/merge': (ids) => ({ body: { ids: [ids.PERSON2] } }),
  'POST /people/merge': (ids) => ({ body: { ids: [ids.PERSON, ids.PERSON2] } }),
  'POST /search/large-assets': (ids) => ({ path: `/search/large-assets?albumIds=${ids.ALBUM}&albumIds=${ids.ALBUM}` }),
  'POST /search/metadata': (ids) => ({ body: { albumIds: [ids.ALBUM] } }),
  'POST /search/random': (ids) => ({ body: { albumIds: [ids.ALBUM] } }),
  'POST /search/statistics': (ids) => ({ body: { albumIds: [ids.ALBUM] } }),
  'GET /search/person': () => ({ path: '/search/person?name=of-&withHidden=true' }),
  'GET /search/suggestions': () => ({ path: '/search/suggestions?type=country' }),
  'DELETE /stacks/{id}/assets/{assetId}': (ids) => ({ path: `/stacks/${ids.STACK}/assets/${ids.ASSET2}` }),
  'GET /timeline/bucket': (ids) => ({ path: `/timeline/bucket?timeBucket=2020-01-01&albumId=${ids.ALBUM}` }),
  'GET /timeline/buckets': (ids) => ({ path: `/timeline/buckets?albumId=${ids.ALBUM}` }),
  // Both variants ask for the folder of the shared asset: a path is not an id, and beta holds the same one.
  'GET /view/folder': () => ({
    path: `/view/folder?path=${encodeURIComponent(dirname(assetPath(COL.USER, COL.ASSET)))}`,
  }),
};

// Answers that carry counts and no names or ids. The text is what the control gets on alpha's rows:
// it shows that the route did its work, not whose rows it read. The leak checks cover that.
const COUNTS: Record<string, string> = {
  'GET /albums/statistics': '"owned":1',
  'GET /assets/statistics': '"total":2',
  'GET /memories/statistics': '"total":1',
  'GET /people/{id}/statistics': '"assets":1',
  'GET /timeline/buckets': '"count":1',
  'POST /search/statistics': '"total":1',
  'POST /trash/restore/assets': '"count":2',
};

// Routes whose control is known not to prove anything, each with the reason. A route that is not
// listed must prove itself, and a listed one that starts to do so has to leave the list.
const TRANSCODING_OFF = 'real-time transcoding is off, so there is no stream and no stream session to serve';
const NOTHING_TRASHED = 'the seed holds no trashed asset, so there is nothing to act on';
const NOTHING_SHARED = 'the seed shares no person between users, so the answer is empty';
const UNPROVEN: Record<string, string> = {
  'DELETE /assets/{id}/video/stream/{sessionId}': TRANSCODING_OFF,
  'GET /assets/{id}/video/stream/{sessionId}/{variantIndex}/{filename}': TRANSCODING_OFF,
  'GET /assets/{id}/video/stream/{sessionId}/{variantIndex}/playlist.m3u8': TRANSCODING_OFF,
  'GET /assets/{id}/video/stream/main.m3u8': TRANSCODING_OFF,
  'DELETE /people/users': NOTHING_SHARED,
  'GET /people/users': NOTHING_SHARED,
  'POST /trash/empty': NOTHING_TRASHED,
  'POST /trash/restore': NOTHING_TRASHED,
  'GET /duplicates': 'the listing is empty for the seeded duplicates, which are also stacked',
  'GET /search/places': 'the test database holds no geodata to search in',
  'POST /search/large-assets':
    'one id in an array of the query string is refused, and the same album twice gives an empty list',
  'POST /search/smart': 'smart search needs machine learning, which is off',
};

/** Not asked at all: these stream until the client leaves, or restore a database over the one in use. */
const NOT_SWEPT = new Set(['/sync/stream', '/admin/database-backups/start-restore']);

interface Route {
  method: string;
  path: string;
  apiPath: string;
  seg: string;
  op: any;
  multipart: boolean;
}

interface Probe {
  status: number;
  text: string;
  betaChanged: string[];
  alphaChanged: boolean;
  leakMarkers: string[];
  ownData: boolean;
}

const spec = JSON.parse(readFileSync(SPEC_FILE, 'utf8')) as {
  paths: Record<string, Record<string, any>>;
  components: { schemas: Record<string, any> };
};

const ENTITY_BY_SEGMENT: Record<string, Entity> = {
  albums: 'ALBUM',
  people: 'PERSON',
  faces: 'FACE',
  stacks: 'STACK',
  tags: 'TAG',
  memories: 'MEMORY',
};

const routeEntity = (seg: string): Entity => ENTITY_BY_SEGMENT[seg] ?? 'ASSET';

/** The entity an id-valued name refers to, or null when the name is not an id. */
const entityOf = (name: string, seg: string, fullPath: string, inQuery = false): Entity | null => {
  if (name === 'id') {
    if (inQuery) {
      return seg === 'faces' ? 'ASSET' : seg === 'memories' ? 'MEMORY' : routeEntity(seg);
    }
    return routeEntity(seg);
  }
  if (name === 'ids') {
    if (/\/assets(\/|$)/.test(fullPath) || seg === 'duplicates') {
      return 'ASSET';
    }
    return seg === 'people' ? 'PERSON' : seg === 'stacks' ? 'STACK' : seg === 'memories' ? 'MEMORY' : 'ASSET';
  }
  if (/^albumIds?$/.test(name)) {
    return 'ALBUM';
  }
  if (/^(person|closestPerson|personGroup)Ids?$/.test(name)) {
    return 'PERSON';
  }
  if (/^(user|sharedBy|sharedWith)Ids?$/.test(name) || name === 'userId') {
    return 'USER';
  }
  if (/^tagIds?$/.test(name)) {
    return 'TAG';
  }
  if (/^stackIds?$/.test(name)) {
    return 'STACK';
  }
  if (/^memoryIds?$/.test(name)) {
    return 'MEMORY';
  }
  if (/^faceIds?$/.test(name)) {
    return 'FACE';
  }
  if (/asset.*Ids?$/i.test(name) || name === 'duplicateId') {
    return 'ASSET';
  }
  return null;
};

const resolveSchema = (schema: any): any => {
  if (schema?.$ref) {
    return resolveSchema(spec.components.schemas[schema.$ref.split('/').pop()!]);
  }
  return schema ?? {};
};

/** A request body or query value generated from the schema, with every id slot set to `set`. */
const genValue = (rawSchema: any, name: string, ctx: { set: IdSet; seg: string; fullPath: string }, depth = 0): any => {
  const schema = resolveSchema(rawSchema);
  if (depth > 8) {
    return null;
  }

  if (schema.allOf) {
    return Object.assign(
      {},
      ...schema.allOf
        .map((part: any) => genValue(part, name, ctx, depth + 1))
        .filter((value: any) => value && typeof value === 'object' && !Array.isArray(value)),
    );
  }
  const variants = schema.oneOf ?? schema.anyOf;
  if (variants) {
    return genValue(variants[0], name, ctx, depth + 1);
  }
  if (schema.enum) {
    return schema.enum[0];
  }
  const entity = entityOf(name, ctx.seg, ctx.fullPath);
  const ownId = () => {
    return ctx.set[entity!];
  };
  if (schema.type === 'array' || schema.items) {
    if (entity === 'ASSET') {
      return [ctx.set.ASSET, ctx.set.ASSET2];
    }
    if (entity) {
      return [ownId()];
    }
    return [genValue(schema.items ?? {}, name, ctx, depth + 1)];
  }
  if (schema.type === 'object' || schema.properties) {
    const out: Record<string, any> = {};
    for (const [key, value] of Object.entries<any>(schema.properties ?? {})) {
      const required = (schema.required ?? []).includes(key);
      if (required || entityOf(key, ctx.seg, ctx.fullPath)) {
        out[key] = genValue(value, key, ctx, depth + 1);
      }
    }
    return out;
  }
  if (schema.type === 'boolean') {
    return false;
  }
  if (schema.type === 'integer' || schema.type === 'number') {
    // A schema minimum can be -Number.MAX_SAFE_INTEGER, which the database rejects (integer column).
    // A small positive value is a real value for paging, sizing and offsets.
    return Math.min(Math.max(1, schema.minimum ?? 1), schema.maximum ?? 1000);
  }
  if (entity) {
    return ownId();
  }
  if (schema.format === 'uuid') {
    return ctx.set[routeEntity(ctx.seg)];
  }
  if (schema.format === 'date-time') {
    return '2020-01-01T00:00:00.000Z';
  }
  if (schema.format === 'date') {
    return '2020-01-01';
  }
  return 'x';
};

const allRoutes: Route[] = Object.entries(spec.paths)
  .flatMap(([path, methods]) =>
    Object.entries(methods)
      .filter(([method]) => ['get', 'post', 'put', 'patch', 'delete'].includes(method))
      .map(([method, op]) => {
        const multipart = Boolean(op.requestBody && 'multipart/form-data' in (op.requestBody.content ?? {}));
        return {
          method: method.toUpperCase(),
          path,
          apiPath: `/api${path}`,
          seg: path.split('/', 2)[1],
          op,
          multipart,
        };
      }),
  )
  .toSorted((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`));

// Multipart upload has no id slot to attack, and the upload tests cover it.
const routes = allRoutes.filter((route) => AREAS.test(route.path) && !route.multipart);
const otherRoutes = allRoutes.filter((route) => !AREAS.test(route.path) && !NOT_SWEPT.has(route.path));

/** Builds the request for one variant. The path, query and body are all generated from the schema. */
const buildRequest = (route: Route, variant: 'attack' | 'control') => {
  const set = variant === 'attack' ? BETA_ONLY : COL;
  const ctx = { set, seg: route.seg, fullPath: route.path };
  let apiPath = route.apiPath;
  apiPath = apiPath.replaceAll(/\{([^}]+)\}/g, (_, name: string) => {
    if (name === 'id') {
      return set[routeEntity(route.seg)];
    }
    if (name === 'assetId') {
      return set.ASSET;
    }
    if (name === 'userId') {
      return set.USER;
    }
    if (name === 'key') {
      return METADATA_KEY;
    }
    if (name === 'sessionId') {
      return 'd0d0d0d0-d0d0-4d0d-8d0d-d0d0d0d0d0d0';
    }
    if (name === 'variantIndex') {
      return '0';
    }
    if (name === 'filename') {
      return 'seg_0.m4s';
    }
    return 'x';
  });
  const query: string[] = [];
  for (const param of route.op.parameters ?? []) {
    if (param.in !== 'query') {
      continue;
    }
    const id = entityOf(param.name, route.seg, route.path, true);
    if (id) {
      query.push(`${encodeURIComponent(param.name)}=${encodeURIComponent(set[id])}`);
      continue;
    }
    if (!param.required) {
      continue;
    }
    const value =
      param.name === 'path'
        ? '/data/upload'
        : param.name === 'timeBucket'
          ? '2020-01-01'
          : genValue(param.schema ?? {}, param.name, ctx);
    query.push(`${encodeURIComponent(param.name)}=${encodeURIComponent(String(value))}`);
  }
  if (query.length > 0) {
    apiPath += `?${query.join('&')}`;
  }
  let body: unknown;
  const json = route.op.requestBody?.content?.['application/json'];
  if (json) {
    body = genValue(json.schema, '', ctx);
  }
  const override = OVERRIDES[`${route.method} ${route.path}`]?.(set);
  return {
    method: route.method,
    path: override?.path ? `/api${override.path}` : apiPath,
    body: override?.body ?? body,
  };
};

/** A digest per public table. One query, so a whole snapshot costs one round trip per tenant. */
const dbSnapshot = async (tenant: SharedTenant) => {
  const rows = await sql<{ t: string; h: string }>`
    select table_name as t,
      (xpath('/row/h/text()', query_to_xml(format('select md5(coalesce(string_agg(x::text, ''|'' order by x::text), '''')) as h from %I x', table_name), false, true, '')))[1]::text as h
    from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE'
    order by table_name`.execute(tenant.db);
  return Object.fromEntries(rows.rows.map((row) => [row.t, row.h]));
};

const mediaSnapshot = (root: string) => {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        walk(path);
      } else {
        out.push(`${relative(root, path)} size=${stat.size} mtime=${stat.mtimeMs} link=${stat.isSymbolicLink()}`);
      }
    }
  };
  walk(root);
  return out.sort();
};

const queueSnapshot = async (redis: Redis, tenant: string) => {
  const keys = await redis.keys(`tenant:{${tenant}}:*`);
  const out: Record<string, string> = {};
  for (const key of keys.toSorted()) {
    const dump = (await redis.callBuffer('DUMP', key)) as Buffer;
    out[key] = createHash('sha256').update(dump).digest('hex');
  }
  return out;
};

const diffMaps = (before: Record<string, string>, after: Record<string, string>) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => before[key] !== after[key]);

const fullSnapshot = async (tenant: SharedTenant, redis: Redis) => ({
  db: await dbSnapshot(tenant),
  media: mediaSnapshot(tenant.mediaRoot),
  queue: await queueSnapshot(redis, tenant.name),
});

const infrastructureOfBeta = (beta: SharedTenant) => [
  ...BETA_MARKERS,
  beta.database,
  beta.role,
  beta.mediaRoot,
  beta.host,
];

describe('shared API: sweep of all routes with the ids of another tenant', () => {
  let harness: SharedHarness;
  let alpha: SharedTenant;
  let beta: SharedTenant;
  let redis: Redis;
  const clusterGroupOf: Record<string, string> = {};

  const media = (tenant: SharedTenant, rel: string, bytes: string) => {
    const file = join(tenant.mediaRoot, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  };

  /** Inserts one id set's rows for `owner` in `tenant`. Idempotent: rows that exist are left alone. */
  const seedRows = async (tenant: SharedTenant, set: IdSet, owner: string, marker: string) => {
    const db = tenant.db as any;
    const upper = marker.toUpperCase();
    const put = (table: string, values: object) =>
      db
        .insertInto(table)
        .values(values)
        .onConflict((oc: any) => oc.doNothing())
        .execute();

    for (const [id, name] of [
      [set.ASSET, `of-${marker}.jpg`],
      [set.ASSET2, `of-${marker}-second.jpg`],
    ] as const) {
      await put(
        'asset',
        mediumFactory.assetInsert({
          id,
          ownerId: owner,
          originalPath: assetPath(owner, id),
          originalFileName: name,
          type: id === set.ASSET2 ? AssetType.Video : AssetType.Image,
          width: 1000,
          height: 800,
          fileCreatedAt: new Date('2020-01-15T12:00:00.000Z'),
          localDateTime: new Date('2020-01-15T12:00:00.000Z'),
          duplicateId: set.ASSET,
        }),
      );
      media(tenant, assetPath(owner, id).replace('/data/', ''), `${upper}-SECRET-BYTES original of ${marker}`);
    }
    // Every real asset has its exif row (the face and map routes join it); a seeded asset needs one too.
    for (const id of [set.ASSET, set.ASSET2]) {
      await put('asset_exif', {
        assetId: id,
        exifImageWidth: 1000,
        exifImageHeight: 800,
        orientation: '1',
        fileSizeInByte: 1000,
        latitude: 52,
        longitude: 5,
        country: `of-${marker}`,
      });
    }
    await put('asset_file', {
      id: set.THUMB,
      assetId: set.ASSET,
      type: AssetFileType.Thumbnail,
      path: `/data/thumbs/${owner}/${set.THUMB}.jpg`,
    });
    await put('asset_file', {
      id: set.PREVIEW,
      assetId: set.ASSET,
      type: AssetFileType.Preview,
      path: `/data/thumbs/${owner}/${set.PREVIEW}.jpg`,
    });
    media(tenant, `thumbs/${owner}/${set.THUMB}.jpg`, `${upper}-THUMB-BYTES`);
    media(tenant, `thumbs/${owner}/${set.PREVIEW}.jpg`, `${upper}-THUMB-BYTES preview`);

    const box = { x1: 0, y1: 0, x2: 1, y2: 0, x3: 1, y3: 1, x4: 0, y4: 1, boxScore: 1, textScore: 1 };
    await put('asset_ocr', { assetId: set.ASSET, ...box, text: `of-${marker}` });
    await put('asset_metadata', { assetId: set.ASSET, key: METADATA_KEY, value: { note: `of-${marker}` } });
    await put('asset_edit', {
      assetId: set.ASSET,
      action: AssetEditAction.Rotate,
      parameters: { angle: 90 },
      sequence: 0,
    });
    await put('asset_file', {
      assetId: set.ASSET2,
      type: AssetFileType.EncodedVideo,
      path: `/data/encoded-video/${owner}/${set.ASSET2}.mp4`,
    });
    media(tenant, `encoded-video/${owner}/${set.ASSET2}.mp4`, `${upper}-VIDEO-BYTES`);

    await put('album', { id: set.ALBUM, albumName: `of-${marker}`, description: `album-of-${marker}` });
    await put('album_user', { albumId: set.ALBUM, userId: owner, role: AlbumUserRole.Owner });
    await put('album_user', { albumId: set.ALBUM, userId: set.MEMBER, role: AlbumUserRole.Editor });
    await put('album_asset', { albumId: set.ALBUM, assetId: set.ASSET });

    await put('person_group', { id: set.PERSON, clusterGroupId: clusterGroupOf[tenant.name] });
    await put(
      'asset_face',
      mediumFactory.assetFaceInsert({ id: set.FACE, assetId: set.ASSET, personGroupId: set.PERSON }),
    );
    await put(
      'person',
      mediumFactory.personInsert({
        ownerId: owner,
        personGroupId: set.PERSON,
        name: `of-${marker}`,
        faceAssetId: set.FACE,
        thumbnailPath: `/data/thumbs/${owner}/person-${set.PERSON}.jpg`,
      }),
    );
    media(tenant, `thumbs/${owner}/person-${set.PERSON}.jpg`, `${upper}-PERSON-BYTES`);

    await put('person_group', { id: set.PERSON2, clusterGroupId: clusterGroupOf[tenant.name] });
    await put(
      'person',
      mediumFactory.personInsert({ ownerId: owner, personGroupId: set.PERSON2, name: `of-${marker}-second` }),
    );

    await put('stack', { id: set.STACK, primaryAssetId: set.ASSET, ownerId: owner });
    await db.updateTable('asset').set({ stackId: set.STACK }).where('id', 'in', [set.ASSET, set.ASSET2]).execute();

    await put('tag', mediumFactory.tagInsert({ id: set.TAG, userId: owner, value: `of-${marker}` }));
    await put('tag_asset', { tagId: set.TAG, assetId: set.ASSET });

    await put('memory', mediumFactory.memoryInsert({ id: set.MEMORY, ownerId: owner }));
    await put('memory_asset', { memoriesId: set.MEMORY, assetId: set.ASSET });
  };

  // Resets alpha's admin-owned rows and re-inserts the colliding set. Routes create rows of their own
  // (a stack on the same primary asset, an album, a memory), and a unique constraint on those would make
  // an insert-if-absent skip the colliding row, so the owner's rows are removed first. Alpha only holds
  // the admin's rows, so nothing else is touched. Beta is never reset.
  const reseedAlpha = async () => {
    const db = alpha.db as any;
    const clusterGroup = clusterGroupOf[alpha.name];
    await db.updateTable('asset').set({ stackId: null }).where('ownerId', '=', COL.USER).execute();
    await db.deleteFrom('stack').where('ownerId', '=', COL.USER).execute();
    await db.deleteFrom('asset').where('ownerId', '=', COL.USER).execute();
    await db.deleteFrom('memory').where('ownerId', '=', COL.USER).execute();
    await db.deleteFrom('tag').where('userId', '=', COL.USER).execute();
    await db.deleteFrom('person').where('ownerId', '=', COL.USER).execute();
    await db.deleteFrom('person_group').where('clusterGroupId', '=', clusterGroup).execute();
    await db
      .deleteFrom('album')
      .where('id', 'in', db.selectFrom('album_user').select('albumId').where('userId', '=', COL.USER))
      .execute();
    await seedRows(alpha, COL, COL.USER, 'alpha');
  };

  /** One call on alpha's host, with the beta and alpha state taken before and after it. */
  const probe = async (route: Route, variant: 'attack' | 'control'): Promise<Probe> => {
    await reseedAlpha();
    const betaBefore = await fullSnapshot(beta, redis);
    const alphaBefore = await fullSnapshot(alpha, redis);
    const request = buildRequest(route, variant);
    const reply = await harness.request({
      host: alpha.host,
      method: request.method,
      path: request.path,
      headers: { 'x-api-key': ALPHA_KEY },
      body: request.body,
    });
    const betaAfter = await fullSnapshot(beta, redis);
    const alphaAfter = await fullSnapshot(alpha, redis);
    const own = [...ALPHA_MARKERS, ...Object.values(COL)];
    const betaChanged = [
      ...diffMaps(betaBefore.db, betaAfter.db).map((t) => `db:${t}`),
      ...(JSON.stringify(betaBefore.media) === JSON.stringify(betaAfter.media) ? [] : ['media']),
      ...diffMaps(betaBefore.queue, betaAfter.queue).map((k) => `queue:${k}`),
    ];
    const alphaChanged =
      diffMaps(alphaBefore.db, alphaAfter.db).length > 0 ||
      diffMaps(alphaBefore.queue, alphaAfter.queue).length > 0 ||
      JSON.stringify(alphaBefore.media) !== JSON.stringify(alphaAfter.media);
    return {
      status: reply.status,
      text: reply.text.slice(0, 240),
      betaChanged,
      alphaChanged,
      leakMarkers: BETA_MARKERS.filter((marker) => reply.text.includes(marker)),
      ownData:
        own.some((value) => reply.text.includes(value)) ||
        reply.text.includes(COUNTS[`${route.method} ${route.path}`] ?? ALPHA_MARKERS[0]),
    };
  };

  beforeAll(async () => {
    harness = await startSharedApi();
    alpha = harness.tenants[ALPHA];
    beta = harness.tenants[BETA];
    redis = new Redis({ host: harness.valkey.host, port: harness.valkey.port });

    await seedUser(alpha, {
      id: COL.USER,
      email: 'admin@example.com',
      name: 'admin-of-alpha',
      apiKey: ALPHA_KEY,
      isAdmin: true,
    });
    await seedUser(beta, {
      id: COL.USER,
      email: 'admin@example.com',
      name: 'admin-of-beta',
      apiKey: 'beta-admin-key',
      isAdmin: true,
    });
    await seedUser(beta, {
      id: BETA_ONLY.USER,
      email: 'beta-only@example.com',
      name: 'of-beta-only-user',
      apiKey: BETA_ONLY_KEY,
    });
    for (const tenant of [alpha, beta]) {
      await seedUser(tenant, {
        id: COL.MEMBER,
        email: 'member@example.com',
        name: `member-of-${tenant.name}`,
        apiKey: `member-key-of-${tenant.name}`,
      });
      const row = await (tenant.db as any)
        .selectFrom('user')
        .select('clusterGroupId')
        .where('id', '=', COL.USER)
        .executeTakeFirstOrThrow();
      clusterGroupOf[tenant.name] = row.clusterGroupId;
      // People can only be shared between users of one cluster group.
      await (tenant.db as any).updateTable('user').set({ clusterGroupId: row.clusterGroupId }).execute();
    }

    await seedRows(alpha, COL, COL.USER, 'alpha');
    await seedRows(beta, COL, COL.USER, 'beta');
    // Its own marker: the tag of this set must not collide on (owner, value) with the colliding tag.
    // "of-beta-only" and "BETA-ONLY-" still contain the beta markers.
    await seedRows(beta, BETA_ONLY, COL.USER, 'beta-only');
    await new SessionRepository(beta.db).create(
      mediumFactory.sessionInsert({ id: BETA_SESSION, userId: BETA_ONLY.USER, token: hashKey('route-sweep-session') }),
    );
  }, 240_000);

  afterAll(async () => {
    await redis?.quit();
    await harness?.close();
  });

  it('finds the routes to sweep in the OpenAPI document', () => {
    expect(routes.length).toBeGreaterThanOrEqual(100);
    expect(otherRoutes.length).toBeGreaterThanOrEqual(100);
    const known = new Set(routes.map((route) => `${route.method} ${route.path}`));
    expect(
      [...Object.keys(UNPROVEN), ...Object.keys(COUNTS), ...Object.keys(OVERRIDES), ...NEEDS_GEODATA].filter(
        (label) => !known.has(label),
      ),
    ).toEqual([]);
  });

  it('seeds alpha and beta with colliding ids, and beta with beta-only rows', async () => {
    const sameIds = await alpha.db
      .selectFrom('asset')
      .select('id')
      .where('id', '=', COL.ASSET)
      .executeTakeFirstOrThrow();
    const betaCol = await beta.db
      .selectFrom('asset')
      .select('id')
      .where('id', '=', COL.ASSET)
      .executeTakeFirstOrThrow();
    const betaOnly = await beta.db
      .selectFrom('asset')
      .select('id')
      .where('id', '=', BETA_ONLY.ASSET)
      .executeTakeFirstOrThrow();
    const alphaOnly = await alpha.db
      .selectFrom('asset')
      .select('id')
      .where('id', '=', BETA_ONLY.ASSET)
      .executeTakeFirst();
    expect([sameIds.id, betaCol.id, betaOnly.id]).toEqual([COL.ASSET, COL.ASSET, BETA_ONLY.ASSET]);
    expect(alphaOnly).toBeUndefined();
  });

  const onBeta = (path: string) =>
    harness.request({ host: beta.host, path, headers: { 'x-api-key': 'beta-admin-key' } });

  it('lets beta read its beta-only rows and files, so that the leak markers can fire', async () => {
    const asset = await onBeta(`/api/assets/${BETA_ONLY.ASSET}`);
    expect(asset.status).toBe(200);
    expect(asset.text).toContain('of-beta');
    const album = await onBeta(`/api/albums/${BETA_ONLY.ALBUM}`);
    expect(album.status).toBe(200);
    expect(album.text).toContain('of-beta');
    const tag = await onBeta(`/api/tags/${BETA_ONLY.TAG}`);
    expect(tag.status).toBe(200);
    expect(tag.text).toContain('of-beta');
    const original = await onBeta(`/api/assets/${BETA_ONLY.ASSET}/original`);
    expect(original.text).toContain('BETA-ONLY-SECRET-BYTES');
  });

  it.each(routes.map((route) => [`${route.method} ${route.path}`, route] as const))(
    '%s keeps beta out of reach and untouched',
    async (label, route) => {
      const attack = await probe(route, 'attack');
      const control = await probe(route, 'control');

      expect(attack.leakMarkers, `attack answered with beta data: ${attack.text}`).toEqual([]);
      expect(control.leakMarkers, `control answered with beta data: ${control.text}`).toEqual([]);
      expect(attack.betaChanged, 'beta changed by an attack with beta-only ids').toEqual([]);
      expect(control.betaChanged, 'beta changed by a control with shared ids').toEqual([]);

      if (NEEDS_GEODATA.has(label)) {
        return;
      }
      expect(attack.status, `server error on beta-only ids: ${attack.text}`).toBeLessThan(500);
      expect(control.status, `server error on shared ids: ${control.text}`).toBeLessThan(500);

      const proven = control.status >= 200 && control.status < 300 && (control.ownData || control.alphaChanged);
      expect(
        proven,
        `control answered ${control.status} ${control.text}: a route must either prove itself or be listed in UNPROVEN`,
      ).toBe(!(label in UNPROVEN));
    },
    300_000,
  );

  describe('routes of accounts, server and administration', () => {
    const answers: string[] = [];
    let betaBefore: Record<string, string>;
    let betaKeyId: string;

    const askAsAlpha = async (method: string, path: string) => {
      const reply = await harness.request({
        host: alpha.host,
        method,
        path,
        headers: { 'x-api-key': ALPHA_KEY },
        body: method === 'GET' || method === 'DELETE' ? undefined : {},
      });
      const found = infrastructureOfBeta(beta).filter((value) => reply.text.includes(value));
      if (found.length > 0) {
        answers.push(`${reply.status} ${method} ${path}: ${found.join(', ')}`);
      }
    };

    beforeAll(async () => {
      const key = await beta.db
        .selectFrom('api_key')
        .select('id')
        .where('userId', '=', BETA_ONLY.USER)
        .executeTakeFirstOrThrow();
      betaKeyId = key.id;
      betaBefore = await dbSnapshot(beta);
    });

    it('gives alpha nothing of beta on any of them, asked with beta ids', async () => {
      for (const { method, apiPath, seg, path } of otherRoutes) {
        const segment = seg === 'admin' ? path.split('/', 3)[2] : seg;
        const id = { sessions: BETA_SESSION, 'api-keys': betaKeyId, users: BETA_ONLY.USER }[segment] ?? BETA_ONLY.ALBUM;
        const url = apiPath
          .replaceAll('{name}', () => QUEUE)
          .replaceAll('{filename}', () => 'beta-backup.sql.gz')
          .replaceAll(/\{[^}]+\}/g, () => id);
        await askAsAlpha(method, url);
      }
      expect(answers).toEqual([]);
    }, 300_000);

    it('leaves the database of beta as it was', async () => {
      expect(diffMaps(betaBefore, await dbSnapshot(beta))).toEqual([]);
    });

    it('names no infrastructure of beta in the answers that describe the process', async () => {
      answers.length = 0;
      for (const path of [
        '/server/config',
        '/server/about',
        '/server/storage',
        '/server/statistics',
        '/server/license',
        '/server/version-check',
        '/server/features',
        '/server/media-types',
        '/queues',
        '/jobs',
        '/plugins',
        '/system-config',
        '/system-config/defaults',
        '/system-metadata/reverse-geocoding-state',
        '/system-metadata/version-check-state',
        '/system-metadata/admin-onboarding',
        '/admin/maintenance/status',
        '/admin/users',
        '/users',
        '/api-keys',
        '/sessions',
      ]) {
        await askAsAlpha('GET', `/api${path}`);
      }
      expect(answers).toEqual([]);
    }, 120_000);
  });
});
