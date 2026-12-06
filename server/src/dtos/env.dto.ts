import z from 'zod';
import { ImmichEnvironmentSchema, LogFormatSchema, LogLevelSchema } from 'src/enum.js';
import { IsIPRange } from 'src/validation.js';

// TODO import from sql-tools once the swagger plugin supports external enums
enum DatabaseSslMode {
  Disable = 'disable',
  Allow = 'allow',
  Prefer = 'prefer',
  Require = 'require',
  VerifyFull = 'verify-full',
}

const DatabaseSslModeSchema = z.enum(DatabaseSslMode).describe('Database SSL mode').meta({ id: 'DatabaseSslMode' });
const absolutePath = z.string().regex(/^\//, 'Must be an absolute path').optional();
/**
Treat certain strings as booleans and coerce them to boolean
Ideal for environment variables that are strings but should be treated as booleans
@docs https://zod.dev/api?id=stringbool
*/
const stringBool = z.stringbool();

const trustedProxiesSchema = z
  .string()
  .optional()
  .transform((s) =>
    s
      ? s
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean)
      : undefined,
  )

  .pipe(z.union([z.undefined(), IsIPRange({ requireCIDR: false })]));

export const EnvSchema = z
  .object({
    IMMICH_API_METRICS_PORT: z.coerce.number().int().optional(),
    IMMICH_BUILD_DATA: z.string().optional(),
    IMMICH_BUILD: z.string().optional(),
    IMMICH_BUILD_URL: z.string().optional(),
    IMMICH_BUILD_IMAGE: z.string().optional(),
    IMMICH_BUILD_IMAGE_URL: z.string().optional(),
    IMMICH_CONFIG_FILE: z.string().optional(),
    IMMICH_HELMET_FILE: z.string().optional(),
    IMMICH_ENV: ImmichEnvironmentSchema.optional(),
    IMMICH_HOST: z.string().optional(),
    IMMICH_IGNORE_MOUNT_CHECK_ERRORS: stringBool.optional(),
    IMMICH_MINIMUM_DISK_SPACE_BYTES: z.coerce.number().int().optional(),
    IMMICH_LOG_LEVEL: LogLevelSchema.optional(),
    IMMICH_LOG_FORMAT: LogFormatSchema.optional(),
    IMMICH_MEDIA_LOCATION: absolutePath,
    IMMICH_MICROSERVICES_METRICS_PORT: z.coerce.number().int().optional(),
    IMMICH_ALLOW_EXTERNAL_PLUGINS: stringBool.optional(),
    IMMICH_PLUGINS_INSTALL_FOLDER: absolutePath,
    IMMICH_PORT: z.coerce.number().int().optional(),
    IMMICH_REPOSITORY: z.string().optional(),
    IMMICH_REPOSITORY_URL: z.string().optional(),
    IMMICH_SOURCE_REF: z.string().optional(),
    IMMICH_SOURCE_COMMIT: z.string().optional(),
    IMMICH_SOURCE_URL: z.string().optional(),
    IMMICH_TELEMETRY_INCLUDE: z.string().optional(),
    IMMICH_TELEMETRY_EXCLUDE: z.string().optional(),
    IMMICH_THIRD_PARTY_SOURCE_URL: z.string().optional(),
    IMMICH_THIRD_PARTY_BUG_FEATURE_URL: z.string().optional(),
    IMMICH_THIRD_PARTY_DOCUMENTATION_URL: z.string().optional(),
    IMMICH_THIRD_PARTY_SUPPORT_URL: z.string().optional(),
    IMMICH_ALLOW_SETUP: stringBool.optional(),
    IMMICH_TRUSTED_PROXIES: trustedProxiesSchema,
    IMMICH_WORKERS_INCLUDE: z.string().optional(),
    IMMICH_WORKERS_EXCLUDE: z.string().optional(),
    DB_DATABASE_NAME: z.string().optional(),
    DB_HOSTNAME: z.string().optional(),
    DB_PASSWORD: z.string().optional(),
    DB_PORT: z.coerce.number().int().optional(),
    DB_SKIP_MIGRATIONS: stringBool.optional(),
    DB_SSL_MODE: DatabaseSslModeSchema.optional(),
    DB_URL: z.string().optional(),
    DB_USERNAME: z.string().optional(),
    DB_VECTOR_EXTENSION: z.enum(['pgvector', 'vectorchord']).optional(),
    NO_COLOR: z.string().optional(),
    REDIS_HOSTNAME: z.string().optional(),
    REDIS_PORT: z.coerce.number().int().optional(),
    REDIS_DBINDEX: z.coerce.number().int().optional(),
    REDIS_USERNAME: z.string().optional(),
    REDIS_PASSWORD: z.string().optional(),
    REDIS_SOCKET: z.string().optional(),
    REDIS_URL: z.string().optional(),
    PU_API_HOST: z.string().optional(),
    PU_TENANT_NAME: z.string().optional(),
    PU_SERVICE_ACCOUNT_TOKEN_PATH: z.string().optional(),
    // PixelUnion: shared mode (one API process for many tenants). See src/tenancy/README.md.
    PU_SHARED_API: stringBool.optional(),
    PU_SHARED_WORKER: stringBool.optional(),
    PU_SHARED_BASE_DOMAIN: z.string().optional(),
    PU_SHARED_DIRECTORY_PREFIX: z.string().optional(),
    PU_SHARED_DIRECTORY_MAX_STALE_SECONDS: z.coerce.number().int().positive().optional(),
    PU_SHARED_DIRECTORY_USERNAME: z.string().optional(),
    PU_SHARED_DIRECTORY_PASSWORD: z.string().optional(),
    PU_SHARED_SERVING_STATUSES: z.string().optional(),
    PU_SHARED_CELL: z.string().optional(),
    PU_SHARED_DB_NAME_TEMPLATE: z.string().optional(),
    PU_SHARED_DB_ROLE_TEMPLATE: z.string().optional(),
    PU_SHARED_DB_MAX_POOLS: z.coerce.number().int().positive().optional(),
    PU_SHARED_DB_POOL_SIZE: z.coerce.number().int().positive().optional(),
    PU_SHARED_DB_CONNECTION_IDLE_SECONDS: z.coerce.number().int().positive().optional(),
    PU_SHARED_DB_POOL_IDLE_SECONDS: z.coerce.number().int().positive().optional(),
    PU_SHARED_DB_MAX_CONNECTIONS: z.coerce.number().int().positive().optional(),
    PU_SHARED_MEDIA_ROOT_TEMPLATE: absolutePath,
    PU_SHARED_MEDIA_LOCATION: absolutePath,
    PU_SHARED_SECRETS_DIR: absolutePath,
    PU_SHARED_KEY_PREFIX: z.string().optional(),
    PU_SHARED_MAX_ACTIVE_TENANTS: z.coerce.number().int().positive().optional(),
  })
  .meta({ id: 'EnvDto' });
