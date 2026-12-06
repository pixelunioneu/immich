// PixelUnion: smoke run and measurement of shared mode against the BUILT server (node dist/main.js),
// not a test harness. Local only: it starts a Postgres and a Valkey container and uses a temp directory.
//
//   nest build
//   node test/medium/specs/shared/smoke.mjs "$PWD" [extraTenants=0] [seconds=30]
//   SMOKE_SOAK=180 SMOKE_BASELINE=1 node test/medium/specs/shared/smoke.mjs "$PWD" 100 30
//
// What it does:
//  1. starts Postgres and Valkey containers
//  2. creates a NOINHERIT login role and, per tenant, a NOLOGIN role and a database
//  3. boots a real microservices worker once per tenant under PU_SHARED_WORKER, so that the database is
//     migrated, the mount markers exist and the media location is recorded (beta first, then alpha,
//     whose worker keeps running)
//  4. starts the shared API from dist/main.js
//  5. signs up the same admin (same email and password) in alpha and beta, connects a socket to each,
//     uploads an image to alpha and waits for the worker's event on alpha's socket
//  6. with extraTenants: clones beta into that many tenants and measures memory and throughput from
//     outside; SMOKE_SOAK samples memory under load, SMOKE_BASELINE measures the same build with the
//     flag off
//
// The result is printed as JSON; SMOKE_OUT names a file to write it to as well.
import { execFileSync, spawn } from 'node:child_process';
import {
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const serverDir = resolve(process.argv[2]);
const extraTenants = Number(process.argv[3] ?? 0);
const seconds = Number(process.argv[4] ?? 30);
const require = createRequire(join(serverDir, 'package.json'));
const { io } = require('socket.io-client');
const sharp = require('sharp');

const PG_IMAGE = 'ghcr.io/immich-app/postgres:14-vectorchord0.4.3';
const VALKEY_IMAGE = 'ghcr.io/valkey-io/valkey:9';
const PG_PORT = 55440;
const VALKEY_PORT = 56379;
const API_PORT = 53283;
const METRICS_PORT = 53284;
const PG_PASSWORD = 'smoke-superuser';
const LOGIN = 'smoke_login';
const LOGIN_PASSWORD = 'smoke-login';
const BASE = 'shared.test';
const EMAIL = 'admin@example.com';
const PASSWORD = 'same-password-in-both';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pu-smoke-')));
const logs = join(dir, 'logs');
mkdirSync(logs);
const mediaLocation = join(dir, 'data');
const mediaRoot = (tenant) => join(dir, 'media', 'cell1', tenant);
const configFile = join(dir, 'config.yaml');
const buildData = join(dir, 'build');
mkdirSync(buildData);
// A worker imports geodata at boot. One made-up row per file: nothing here needs a place name.
mkdirSync(join(buildData, 'geodata'));
const geo = (name, text) => writeFileSync(join(buildData, 'geodata', name), text);
geo('admin1CodesASCII.txt', 'XX.01\tSomewhere\tSomewhere\t1\n');
geo('admin2Codes.txt', 'XX.01.001\tNowhere\tNowhere\t2\n');
geo('countryInfo.txt', '');
geo(
  'cities500.txt',
  [
    '3',
    'Smoketown',
    'Smoketown',
    '',
    '10.0',
    '20.0',
    'P',
    'PPL',
    'XX',
    '',
    '01',
    '001',
    '',
    '',
    '1000',
    '',
    '10',
    'Etc/UTC',
    '2026-01-01',
  ].join('\t') + '\n',
);
geo('geodata-date.txt', '2026-01-01T00:00:00+00:00');
geo(
  'ne_10m_admin_0_countries.geojson',
  JSON.stringify({
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: { ADMIN: 'Smokeland', ADM0_A3: 'XXX', TYPE: 'Country' },
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [0, 0],
              [0, 1],
              [1, 1],
              [1, 0],
              [0, 0],
            ],
          ],
        },
      },
    ],
  }),
);
writeFileSync(
  configFile,
  'machineLearning:\n  enabled: false\nnewVersionCheck:\n  enabled: false\nreverseGeocoding:\n  enabled: false\n',
);

const children = [];
const result = { dir, node: process.version };
const sh = (cmd, args, options = {}) =>
  execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
const psql = (database, sql) =>
  sh('docker', [
    'exec',
    '-e',
    `PGPASSWORD=${PG_PASSWORD}`,
    'pu-smoke-pg',
    'psql',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    'postgres',
    '-d',
    database,
    '-c',
    sql,
  ]);
const valkey = (...args) => sh('docker', ['exec', 'pu-smoke-valkey', 'valkey-cli', ...args]);

const cleanup = () => {
  for (const child of children) {
    try {
      sh('pkill', ['-TERM', '-P', String(child.pid)]);
    } catch {}
    try {
      child.kill('SIGTERM');
    } catch {}
  }
  try {
    sh('docker', ['rm', '-f', 'pu-smoke-pg', 'pu-smoke-valkey']);
  } catch {}
};
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(130));

const serverVersion = JSON.parse(readFileSync(join(serverDir, 'package.json'), 'utf8')).version;
// The tenant directory, written the way its controller writes it: one hash and a heartbeat.
const writeTenants = (names) => {
  const record = JSON.stringify({ status: 'active', storageServer: 'cell1', version: serverVersion, quotaGb: null });
  valkey('del', '{directory}:tenants');
  valkey('hset', '{directory}:tenants', ...names.flatMap((name) => [name, record]));
  valkey('set', '{directory}:heartbeat', String(Date.now()));
};

const baseEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  NODE_ENV: 'production',
  IMMICH_ENV: 'production',
  IMMICH_LOG_LEVEL: 'log',
  IMMICH_CONFIG_FILE: configFile,
  IMMICH_BUILD_DATA: buildData,
  IMMICH_HOST: '127.0.0.1',
  DB_VECTOR_EXTENSION: 'vectorchord',
  REDIS_HOSTNAME: '127.0.0.1',
  REDIS_PORT: String(VALKEY_PORT),
  IMMICH_TELEMETRY_INCLUDE: '',
  NO_COLOR: '1',
};

const start = (name, env) => {
  const out = createWriteStream(join(logs, `${name}.log`));
  const child = spawn(process.execPath, ['dist/main.js'], {
    cwd: serverDir,
    env: { ...baseEnv, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(out);
  child.stderr.pipe(out);
  child.on('exit', (code) => out.write(`\n[exit ${code}]\n`));
  children.push(child);
  return child;
};

const waitForLog = async (name, pattern, timeoutMs = 180_000) => {
  const file = join(logs, `${name}.log`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (pattern.test(text)) {
      return text;
    }
    if (/\[exit \d+\]/.test(text)) {
      throw new Error(`${name} exited:\n${text.slice(-3000)}`);
    }
    await sleep(500);
  }
  throw new Error(`${name}: timed out waiting for ${pattern}\n${readFileSync(file, 'utf8').slice(-3000)}`);
};

const startWorker = (tenant) =>
  start(`worker-${tenant}`, {
    PU_SHARED_WORKER: 'true',
    PU_TENANT_NAME: tenant,
    IMMICH_WORKERS_INCLUDE: 'microservices',
    IMMICH_MEDIA_LOCATION: mediaLocation,
    DB_URL: `postgres://postgres:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/smoke_${tenant}`,
    IMMICH_PORT: '0',
  });

const stop = async (child) => {
  // main.js forks the API worker and does not pass a signal on: stop the worker first.
  let workers = [];
  try {
    workers = sh('pgrep', ['-P', String(child.pid)])
      .trim()
      .split('\n')
      .filter(Boolean);
    sh('pkill', ['-TERM', '-P', String(child.pid)]);
  } catch {}
  const exited = new Promise((resolveExit) => child.once('exit', resolveExit));
  child.kill('SIGTERM');
  await exited;
  for (const pid of workers) {
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        process.kill(Number(pid), 0);
        await sleep(100);
      } catch {
        break;
      }
    }
  }
};

const request = ({ host, method = 'GET', path, headers = {}, body }) =>
  new Promise((resolveResponse, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: API_PORT, method, path, headers: { ...headers, host } },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          let json;
          try {
            json = JSON.parse(buffer.toString('utf8'));
          } catch {}
          resolveResponse({ status: res.statusCode, headers: res.headers, buffer, json });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });

const json = (host, method, path, payload, headers = {}) => {
  const body = Buffer.from(JSON.stringify(payload));
  return request({
    host,
    method,
    path,
    body,
    headers: { 'content-type': 'application/json', 'content-length': String(body.length), ...headers },
  });
};

const multipart = (fields, file) => {
  const boundary = `----smoke${Date.now()}`;
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="assetData"; filename="${file.name}"\r\nContent-Type: image/jpeg\r\n\r\n`,
    ),
    file.data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );
  const body = Buffer.concat(parts);
  return {
    body,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': String(body.length) },
  };
};

const hostOf = (tenant) => `${tenant}.${BASE}`;
// main.js forks the API worker: the process that serves requests is its child.
const apiPid = (main) =>
  Number(
    sh('pgrep', ['-P', String(main.pid)])
      .trim()
      .split('\n')[0],
  );
const rssKb = (pid) => Number(sh('ps', ['-o', 'rss=', '-p', String(pid)]).trim());
const cpuSeconds = (pid) => {
  const [minutes, rest] = sh('ps', ['-o', 'cputime=', '-p', String(pid)])
    .trim()
    .split(':')
    .slice(-2);
  return Number(minutes) * 60 + Number(rest);
};

const createTenantDatabase = (tenant, template) => {
  psql('postgres', `CREATE ROLE smoke_role_${tenant} NOLOGIN`);
  psql('postgres', `GRANT smoke_role_${tenant} TO ${LOGIN}`);
  psql(
    'postgres',
    `CREATE DATABASE smoke_${tenant} ${template ? `TEMPLATE smoke_${template} ` : ''}OWNER smoke_role_${tenant}`,
  );
  psql('postgres', `REVOKE CONNECT ON DATABASE smoke_${tenant} FROM PUBLIC`);
  psql('postgres', `GRANT CONNECT ON DATABASE smoke_${tenant} TO ${LOGIN}`);
};
const grantTenant = (tenant) => {
  const role = `smoke_role_${tenant}`;
  psql(
    `smoke_${tenant}`,
    `GRANT USAGE ON SCHEMA public TO ${role}; GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}; GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${role}; GRANT EXECUTE ON ALL ROUTINES IN SCHEMA public TO ${role};`,
  );
};

try {
  // 1. containers
  sh('docker', ['rm', '-f', 'pu-smoke-pg', 'pu-smoke-valkey']);
  sh('docker', [
    'run',
    '-d',
    '--name',
    'pu-smoke-pg',
    '-e',
    `POSTGRES_PASSWORD=${PG_PASSWORD}`,
    '-p',
    `127.0.0.1:${PG_PORT}:5432`,
    PG_IMAGE,
    'postgres',
    '-c',
    'max_connections=500',
    '-c',
    'shared_preload_libraries=vchord.so',
  ]);
  sh('docker', ['run', '-d', '--name', 'pu-smoke-valkey', '-p', `127.0.0.1:${VALKEY_PORT}:6379`, VALKEY_IMAGE]);
  for (let attempt = 0; ; attempt++) {
    try {
      psql('postgres', 'select 1');
      break;
    } catch (error) {
      if (attempt > 60) {
        throw error;
      }
      await sleep(1000);
    }
  }
  await sleep(2000);

  // 2. roles and databases
  psql('postgres', `CREATE ROLE ${LOGIN} NOINHERIT LOGIN PASSWORD '${LOGIN_PASSWORD}'`);
  for (const tenant of ['alpha', 'beta']) {
    createTenantDatabase(tenant);
    mkdirSync(mediaRoot(tenant), { recursive: true });
  }

  // 3. a real worker per tenant: migrations, mount markers, media location
  const pointDataAt = (tenant) => {
    rmSync(mediaLocation, { force: true });
    symlinkSync(mediaRoot(tenant), mediaLocation);
  };
  pointDataAt('beta');
  const betaWorker = startWorker('beta');
  await waitForLog('worker-beta', /Immich Microservices is running|Microservices is running/i);
  await stop(betaWorker);
  grantTenant('beta');
  result.betaWorkerLeft = { markers: readdirSync(mediaRoot('beta')).toSorted() };

  pointDataAt('alpha');
  const alphaWorker = startWorker('alpha');
  await waitForLog('worker-alpha', /Immich Microservices is running|Microservices is running/i);
  grantTenant('alpha');

  // 4. the shared API, from the built entrypoint
  writeTenants(['alpha', 'beta']);
  const apiEnv = {
    PU_SHARED_API: 'true',
    PU_SHARED_BASE_DOMAIN: BASE,
    // No controller refreshes the heartbeat in this run.
    PU_SHARED_DIRECTORY_MAX_STALE_SECONDS: '86400',
    PU_SHARED_CELL: 'cell1',
    PU_SHARED_DB_NAME_TEMPLATE: 'smoke_{tenant}',
    PU_SHARED_DB_ROLE_TEMPLATE: 'smoke_role_{tenant}',
    PU_SHARED_MEDIA_ROOT_TEMPLATE: join(dir, 'media', '{storageServer}', '{tenant}'),
    PU_SHARED_MEDIA_LOCATION: mediaLocation,
    PU_SHARED_DB_MAX_POOLS: String(extraTenants + 16),
    PU_SHARED_DB_MAX_CONNECTIONS: '460',
    IMMICH_WORKERS_INCLUDE: 'api',
    IMMICH_PORT: String(API_PORT),
    // All telemetry on: the metrics are scraped below and must not name a tenant.
    IMMICH_TELEMETRY_INCLUDE: 'all',
    IMMICH_API_METRICS_PORT: String(METRICS_PORT),
    DB_URL: `postgres://${LOGIN}:${LOGIN_PASSWORD}@127.0.0.1:${PG_PORT}/postgres`,
  };
  const api = start('api', apiEnv);
  await waitForLog('api', /Immich Server is listening|is listening on/i);
  result.probe = (await request({ host: 'anything', path: '/api/server/ping' })).json;

  // 5. same admin in both tenants
  const tokens = {};
  const apiKeys = {};
  const userIds = {};
  for (const tenant of ['alpha', 'beta']) {
    const signUp = await json(hostOf(tenant), 'POST', '/api/auth/admin-sign-up', {
      email: EMAIL,
      password: PASSWORD,
      name: `admin-of-${tenant}`,
    });
    if (signUp.status !== 201) {
      throw new Error(`sign-up ${tenant}: ${signUp.status} ${signUp.buffer}`);
    }
    userIds[tenant] = signUp.json.id;
    const login = await json(hostOf(tenant), 'POST', '/api/auth/login', { email: EMAIL, password: PASSWORD });
    tokens[tenant] = login.json.accessToken;
    const key = await json(
      hostOf(tenant),
      'POST',
      '/api/api-keys',
      { name: 'smoke', permissions: ['all'] },
      { authorization: `Bearer ${tokens[tenant]}` },
    );
    apiKeys[tenant] = key.json.secret;
  }
  // alpha's token must mean nothing to beta
  const crossed = await request({
    host: hostOf('beta'),
    path: '/api/users/me',
    headers: { authorization: `Bearer ${tokens.alpha}` },
  });
  result.alphaTokenOnBeta = crossed.status;

  const events = { alpha: [], beta: [] };
  const sockets = {};
  for (const tenant of ['alpha', 'beta']) {
    const socket = io(`http://127.0.0.1:${API_PORT}`, {
      path: '/api/socket.io',
      transports: ['websocket'],
      extraHeaders: { host: hostOf(tenant), authorization: `Bearer ${tokens[tenant]}` },
      reconnection: false,
    });
    socket.onAny((event, ...args) => events[tenant].push([event, JSON.stringify(args).slice(0, 120)]));
    await new Promise((resolveConnect, reject) => {
      socket.on('connect', resolveConnect);
      socket.on('connect_error', reject);
    });
    sockets[tenant] = socket;
  }
  await sleep(1000);

  const image = await sharp({ create: { width: 640, height: 480, channels: 3, background: { r: 200, g: 60, b: 20 } } })
    .jpeg()
    .toBuffer();
  const now = new Date().toISOString();
  const form = multipart(
    { deviceAssetId: 'smoke-1', deviceId: 'smoke', fileCreatedAt: now, fileModifiedAt: now },
    { name: 'smoke.jpg', data: image },
  );
  const upload = await request({
    host: hostOf('alpha'),
    method: 'POST',
    path: '/api/assets',
    body: form.body,
    headers: { ...form.headers, authorization: `Bearer ${tokens.alpha}` },
  });
  result.upload = { status: upload.status, body: upload.json };
  const assetId = upload.json?.id;

  const deadline = Date.now() + 60_000;
  while (
    Date.now() < deadline &&
    !events.alpha.some(([event]) => event === 'on_upload_success' || event === 'AssetUploadReadyV2')
  ) {
    await sleep(500);
  }
  await sleep(2000);
  result.eventsAlpha = events.alpha.map(([event]) => event);
  result.eventsBeta = events.beta.map(([event]) => event);

  const walk = (root) => readdirSync(root, { recursive: true }).filter((entry) => /\.(jpe?g|webp)$/i.test(entry));
  result.filesAlpha = walk(mediaRoot('alpha'));
  result.filesBeta = walk(mediaRoot('beta'));

  const thumbAlpha = await request({
    host: hostOf('alpha'),
    path: `/api/assets/${assetId}/thumbnail`,
    headers: { authorization: `Bearer ${tokens.alpha}` },
  });
  const thumbBeta = await request({
    host: hostOf('beta'),
    path: `/api/assets/${assetId}/thumbnail`,
    headers: { authorization: `Bearer ${tokens.beta}` },
  });
  const original = await request({
    host: hostOf('alpha'),
    path: `/api/assets/${assetId}/original`,
    headers: { authorization: `Bearer ${tokens.alpha}`, range: 'bytes=0-99' },
  });
  result.thumbnail = { alpha: [thumbAlpha.status, thumbAlpha.buffer.length], beta: thumbBeta.status };
  result.originalRange = {
    status: original.status,
    bytes: original.buffer.length,
    sameBytes: original.buffer.equals(image.subarray(0, 100)),
  };

  const keys = valkey('--scan').split('\n').filter(Boolean);
  result.valkeyKeys = {
    total: keys.length,
    alpha: keys.filter((key) => key.startsWith('tenant:{alpha}:')).length,
    beta: keys.filter((key) => key.startsWith('tenant:{beta}:')).length,
    directory: keys.filter((key) => key.startsWith('{directory}:')).toSorted(),
    other: keys.filter((key) => !/^tenant:\{(alpha|beta)\}:/.test(key) && !key.startsWith('{directory}:')),
  };
  for (const socket of Object.values(sockets)) {
    socket.close();
  }

  // Metrics never carry the tenant: nothing in a scrape may name a tenant, its host or the base domain.
  const scrape = await new Promise((resolveScrape, reject) => {
    http
      .get({ host: '127.0.0.1', port: METRICS_PORT, path: '/metrics' }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolveScrape(Buffer.concat(chunks).toString('utf8')));
      })
      .on('error', reject);
  });
  if (process.env.SMOKE_METRICS_OUT) {
    writeFileSync(resolve(process.env.SMOKE_METRICS_OUT), scrape);
  }
  const metricLines = scrape.split('\n').filter((line) => line && !line.startsWith('#'));
  const naming = new RegExp(`alpha|beta|${BASE.replaceAll('.', '\\.')}|${userIds.alpha}|${userIds.beta}`, 'i');
  result.metrics = {
    series: metricLines.length,
    httpServerSeries: metricLines.filter((line) => line.startsWith('http_server')).length,
    namingATenant: metricLines.filter((line) => naming.test(line)).slice(0, 20),
  };

  // 6. measurements from outside
  if (extraTenants > 0) {
    await stop(alphaWorker);
    await stop(api);
    const names = Array.from({ length: extraTenants }, (_, index) => `t${String(index).padStart(4, '0')}`);
    // The forked API worker may outlive its parent for a moment; a template database must have no session.
    await sleep(3000);
    psql('postgres', "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'smoke_beta'");
    for (const name of names) {
      createTenantDatabase(name, 'beta');
      grantTenant(name);
      cpSync(mediaRoot('beta'), mediaRoot(name), { recursive: true });
    }
    writeTenants(['alpha', 'beta', ...names]);
    // Telemetry off for the measurements, as in the flag-off run they are compared with.
    const measured = start('api-measure', { ...apiEnv, IMMICH_TELEMETRY_INCLUDE: '' });
    await waitForLog('api-measure', /\S/, 5000).catch(() => {});
    for (let attempt = 0; attempt < 120; attempt++) {
      try {
        await request({ host: 'x', path: '/api/server/ping' });
        break;
      } catch {
        await sleep(500);
      }
    }
    await waitForLog('api-measure', /Immich Server is listening/, 60_000);
    const servingPid = apiPid(measured);
    result.pids = { main: measured.pid, api: servingPid };
    const key = apiKeys.beta;
    const serve = async (tenant) => {
      for (const path of ['/api/users/me', '/api/albums', '/api/server/config']) {
        const response = await request({ host: hostOf(tenant), path, headers: { 'x-api-key': key } });
        if (response.status !== 200) {
          throw new Error(`${tenant} ${path}: ${response.status} ${response.buffer}`);
        }
      }
    };
    for (let round = 0; round < 30; round++) {
      await serve('beta');
    }
    await sleep(40_000); // pools of the warm-up tenant go idle (connection idle 30 s)
    const before = rssKb(servingPid);
    for (const name of names) {
      await serve(name);
    }
    const active = rssKb(servingPid);
    await sleep(40_000);
    const connectionsIdle = rssKb(servingPid);
    result.memory = {
      tenants: names.length,
      rssMb: {
        before: Math.round(before / 1024),
        active: Math.round(active / 1024),
        connectionsIdle: Math.round(connectionsIdle / 1024),
      },
      perTenantKb: {
        active: Math.round((active - before) / names.length),
        connectionsIdle: Math.round((connectionsIdle - before) / names.length),
      },
    };

    const generator = join(serverDir, 'test/medium/specs/shared/load-generator.mjs');
    const hosts = names.map(hostOf).join(',');
    const scenarios = [
      ['probe, no tenant', hosts, '/api/server/ping', '-', 32],
      ['authenticated read, all tenants, 32 connections', hosts, '/api/users/me', key, 32],
      ['authenticated read, one tenant, 4 connections (= pool size)', hostOf(names[0]), '/api/users/me', key, 4],
      ['authenticated read, one tenant, 32 connections (pool size 4)', hostOf(names[0]), '/api/users/me', key, 32],
      ['albums list, all tenants, 32 connections', hosts, '/api/albums', key, 32],
    ];
    result.throughput = {};
    for (const [title, hostList, path, apiKey, connections] of scenarios) {
      sh(process.execPath, [generator, String(API_PORT), hostList, path, apiKey, String(connections), '3']);
      const runs = [];
      for (let run = 0; run < 3; run++) {
        const cpuBefore = cpuSeconds(servingPid);
        const load = JSON.parse(
          sh(process.execPath, [
            generator,
            String(API_PORT),
            hostList,
            path,
            apiKey,
            String(connections),
            String(seconds),
          ]),
        );
        const cpu = cpuSeconds(servingPid) - cpuBefore;
        runs.push({
          rps: Math.round(load.requests / load.seconds),
          perCpuSecond: Math.round(load.requests / cpu),
          cpuSeconds: Number(cpu.toFixed(1)),
          errors: load.errors,
          p50Ms: load.p50Ms,
          p99Ms: load.p99Ms,
        });
      }
      result.throughput[title] = runs;
    }
    result.rssMbAfterLoad = Math.round(rssKb(servingPid) / 1024);

    // Does memory under load level off? One scenario for a while, RSS sampled as it goes.
    const soakSeconds = Number(process.env.SMOKE_SOAK ?? 0);
    if (soakSeconds > 0) {
      const samples = [];
      const load = spawn(
        process.execPath,
        [generator, String(API_PORT), hosts, '/api/users/me', key, '32', String(soakSeconds)],
        { stdio: 'ignore' },
      );
      const done = new Promise((resolveExit) => load.once('exit', resolveExit));
      const sampler = setInterval(() => samples.push(Math.round(rssKb(servingPid) / 1024)), 15_000);
      await done;
      clearInterval(sampler);
      result.soak = { seconds: soakSeconds, rssMbEvery15s: samples };
    }

    // The same route on the same build with the flag off: one tenant, its own process.
    if (process.env.SMOKE_BASELINE) {
      await stop(measured);
      const plain = start('api-plain', {
        IMMICH_WORKERS_INCLUDE: 'api',
        IMMICH_PORT: String(API_PORT),
        IMMICH_MEDIA_LOCATION: mediaLocation,
        DB_URL: `postgres://postgres:${PG_PASSWORD}@127.0.0.1:${PG_PORT}/smoke_beta`,
      });
      await waitForLog('api-plain', /Immich Server is listening/, 120_000);
      const plainPid = apiPid(plain);
      const plainHost = `127.0.0.1:${API_PORT}`;
      for (let round = 0; round < 30; round++) {
        const response = await request({ host: plainHost, path: '/api/users/me', headers: { 'x-api-key': key } });
        if (response.status !== 200) {
          throw new Error(`flag off: ${response.status} ${response.buffer}`);
        }
      }
      await sleep(10_000);
      result.flagOff = { rssMbIdle: Math.round(rssKb(plainPid) / 1024), throughput: {} };
      for (const [title, path, apiKey, connections] of [
        ['probe', '/api/server/ping', '-', 32],
        ['authenticated read, 32 connections', '/api/users/me', key, 32],
        ['authenticated read, 4 connections', '/api/users/me', key, 4],
        ['albums list, 32 connections', '/api/albums', key, 32],
      ]) {
        sh(process.execPath, [generator, String(API_PORT), plainHost, path, apiKey, String(connections), '3']);
        const runs = [];
        for (let run = 0; run < 3; run++) {
          const cpuBefore = cpuSeconds(plainPid);
          const load = JSON.parse(
            sh(process.execPath, [
              generator,
              String(API_PORT),
              plainHost,
              path,
              apiKey,
              String(connections),
              String(seconds),
            ]),
          );
          const cpu = cpuSeconds(plainPid) - cpuBefore;
          runs.push({
            rps: Math.round(load.requests / load.seconds),
            perCpuSecond: Math.round(load.requests / cpu),
            cpuSeconds: Number(cpu.toFixed(1)),
            errors: load.errors,
            p50Ms: load.p50Ms,
            p99Ms: load.p99Ms,
          });
        }
        result.flagOff.throughput[title] = runs;
      }
      result.flagOff.rssMbAfterLoad = Math.round(rssKb(plainPid) / 1024);
    }
  }

  console.log(JSON.stringify(result, null, 2));
  if (process.env.SMOKE_OUT) {
    writeFileSync(resolve(process.env.SMOKE_OUT), JSON.stringify(result, null, 2));
  }
} catch (error) {
  console.error('SMOKE FAILED:', error);
  console.error('partial result:', JSON.stringify(result, null, 2));
  process.exitCode = 1;
} finally {
  cleanup();
  process.exit();
}
