import { PuReauthRequiredError } from '#lib/services/pu-email-change.ts';
import {
  MigratorApiError,
  getMigrationUploadAuthHeader,
  getMigrationUploadUrl,
} from '#lib/services/pu-migrator.service.ts';
import { MigrationUploadState, migrationUploadStore } from '#lib/stores/migration-upload.ts';
import { sleep, uploadRequest } from '#lib/utils.ts';
import { ExecutorQueue } from '#lib/utils/executor-queue.ts';
import { clearPuOidcAccessTokenCache } from '#lib/utils/pu-oidc.ts';
import { toastManager } from '@immich/ui';
import { t } from 'svelte-i18n';
import { get } from 'svelte/store';

export const migrationUploadQueue = new ExecutorQueue({ concurrency: 1 });

export const DEFAULT_MIGRATION_FILENAME_PATTERN = 'takeout-*.zip';
export const DEFAULT_MIGRATION_MAX_BYTES = 12 * 1024 ** 3;

/** Wait before the one automatic retry after a dropped connection: a short network blip is usually over by then. */
export const MIGRATION_RECONNECT_DELAY_MS = 5000;

function patternToRegex(pattern: string): RegExp {
  const escaped = pattern.replaceAll(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

export function formatMigrationUploadBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

const statusOf = (error: unknown): number | undefined => {
  if (error instanceof MigratorApiError) {
    return error.status;
  }
  if (typeof error === 'object' && error !== null && 'statusCode' in error) {
    return (error as { statusCode: number }).statusCode;
  }
  return undefined;
};

/** The migrator's `detail` text, from either a fetch (MigratorApiError) or the upload XHR (ApiError with the JSON body). */
const detailOf = (error: unknown): string => {
  if (error instanceof MigratorApiError) {
    return error.detail ?? '';
  }
  if (typeof error === 'object' && error !== null && 'details' in error) {
    const details = (error as { details: unknown }).details;
    if (typeof details === 'object' && details !== null && 'detail' in details) {
      const detail = (details as { detail: unknown }).detail;
      return typeof detail === 'string' ? detail : '';
    }
  }
  return '';
};

/** The upload XHR rejects with its `error` event when the connection drops before any response arrives. */
const isConnectionLost = (error: unknown): boolean => error instanceof Event;

type UploadLimits = { filenamePattern: string; maxBytes: number };

/** A message per cause that tells the customer what to do next. Never the raw server text. */
function describeUploadError(error: unknown, limits: UploadLimits): string {
  const $t = get(t);

  if (isConnectionLost(error)) {
    return $t('google_photos_migration_upload_connection_lost');
  }
  if (error instanceof PuReauthRequiredError) {
    return $t('google_photos_migration_reauth_required');
  }

  const status = statusOf(error);
  const detail = detailOf(error).toLowerCase();

  // Only reached after a retry with a freshly refreshed token, so the session is fine and the migrator
  // refused the token itself (for example when it cannot fetch the signing keys). Logging in again would
  // not help and would only loop.
  if (status === 401) {
    return $t('google_photos_migration_upload_server_error');
  }
  if (status === 409) {
    return $t('google_photos_migration_upload_already_started');
  }
  if (status === 413) {
    return $t('google_photos_migration_file_too_large', {
      values: { size: formatMigrationUploadBytes(limits.maxBytes) },
    });
  }
  if (status === 400 && detail.includes('valid zip')) {
    return $t('google_photos_migration_upload_damaged');
  }
  if (status === 400 && (detail.includes('pattern') || detail.includes('filename') || detail.includes('zip'))) {
    return $t('google_photos_migration_invalid_filename', { values: { pattern: limits.filenamePattern } });
  }
  if (status !== undefined && status >= 500) {
    return $t('google_photos_migration_upload_server_error');
  }
  return $t('google_photos_migration_upload_failed');
}

let unloadGuardInstalled = false;

/**
Closing or reloading the tab ends a running upload, and the whole file has to be sent again. Ask first.
Installed on the window rather than in a component, so it still holds after the user navigates elsewhere in
the app while the queue keeps uploading.
*/
function installUnloadGuard() {
  if (unloadGuardInstalled || typeof addEventListener !== 'function') {
    return;
  }
  addEventListener('beforeunload', (event) => {
    if (get(migrationUploadStore.remainingUploads) > 0) {
      event.preventDefault();
    }
  });
  unloadGuardInstalled = true;
}

export type EnqueueMigrationUploadsOptions = {
  files: File[];
  filenamePattern?: string;
  maxBytes?: number;
  existingUploadKeys?: Set<string>;
  onReauthRequired?: () => void;
  onUploadComplete?: () => void | Promise<void>;
};

export type MigrationUploadOptions = Pick<
  EnqueueMigrationUploadsOptions,
  'filenamePattern' | 'maxBytes' | 'onReauthRequired' | 'onUploadComplete'
>;

async function uploadMigrationFile(
  file: File,
  itemId: string,
  options: MigrationUploadOptions,
  retryOn401 = true,
  retryOnDisconnect = true,
): Promise<void> {
  migrationUploadStore.updateItem(itemId, {
    state: MigrationUploadState.UPLOADING,
    progress: 0,
    error: undefined,
  });

  try {
    await uploadRequest<{ status: string; id: string; filename: string }>({
      url: getMigrationUploadUrl(),
      method: 'POST',
      data: file,
      headers: {
        ...(await getMigrationUploadAuthHeader()),
        'X-Filename': file.name,
        'Content-Type': 'application/octet-stream',
      },
      onUploadProgress: (event) => {
        if (event.lengthComputable) {
          migrationUploadStore.updateItem(itemId, { progress: event.loaded / event.total });
        }
      },
    });

    migrationUploadStore.updateItem(itemId, { state: MigrationUploadState.DONE, progress: 1 });
    await options.onUploadComplete?.();
  } catch (error) {
    if (retryOn401 && statusOf(error) === 401) {
      clearPuOidcAccessTokenCache();
      return uploadMigrationFile(file, itemId, options, false, retryOnDisconnect);
    }

    if (retryOnDisconnect && isConnectionLost(error)) {
      migrationUploadStore.updateItem(itemId, { error: get(t)('google_photos_migration_upload_retrying') });
      await sleep(MIGRATION_RECONNECT_DELAY_MS);
      return uploadMigrationFile(file, itemId, options, retryOn401, false);
    }

    // Only a failed token refresh means the session is gone. A 401 after the retry above came with a fresh
    // token, so it is a server-side refusal: show it on the file instead of sending the user to log in.
    if (error instanceof PuReauthRequiredError) {
      options.onReauthRequired?.();
    }

    migrationUploadStore.updateItem(itemId, {
      state: MigrationUploadState.ERROR,
      error: describeUploadError(error, {
        filenamePattern: options.filenamePattern ?? DEFAULT_MIGRATION_FILENAME_PATTERN,
        maxBytes: options.maxBytes ?? DEFAULT_MIGRATION_MAX_BYTES,
      }),
    });
  }
}

export async function enqueueMigrationUploads({
  files,
  filenamePattern = DEFAULT_MIGRATION_FILENAME_PATTERN,
  maxBytes = DEFAULT_MIGRATION_MAX_BYTES,
  existingUploadKeys = new Set<string>(),
  onReauthRequired,
  onUploadComplete,
}: EnqueueMigrationUploadsOptions): Promise<void> {
  const $t = get(t);
  const filenameRegex = patternToRegex(filenamePattern);
  const uploadOptions: MigrationUploadOptions = { filenamePattern, maxBytes, onReauthRequired, onUploadComplete };
  const tasks: Promise<void>[] = [];

  installUnloadGuard();

  for (const file of files) {
    const key = `${file.name}\t${file.size}`;
    if (existingUploadKeys.has(key)) {
      toastManager.primary($t('google_photos_migration_already_uploaded', { values: { name: file.name } }));
      continue;
    }

    if (!filenameRegex.test(file.name)) {
      toastManager.warning($t('google_photos_migration_invalid_filename', { values: { pattern: filenamePattern } }));
      continue;
    }

    if (file.size > maxBytes) {
      toastManager.warning(
        $t('google_photos_migration_file_too_large', { values: { size: formatMigrationUploadBytes(maxBytes) } }),
      );
      continue;
    }

    const itemId = migrationUploadStore.addItem(file);
    tasks.push(migrationUploadQueue.addTask(() => uploadMigrationFile(file, itemId, uploadOptions)));
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }
}

export function retryMigrationUpload(file: File, itemId: string, options: MigrationUploadOptions): Promise<void> {
  installUnloadGuard();
  migrationUploadStore.updateItem(itemId, { state: MigrationUploadState.PENDING, error: undefined });
  return migrationUploadQueue.addTask(() => uploadMigrationFile(file, itemId, options));
}
