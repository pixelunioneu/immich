import z from 'zod';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import type { SharedApiSettings, SharedSettings } from 'src/tenancy/shared-settings.js';

/**
PixelUnion: the one place code asks "am I running shared?".

The two switches are read straight from the environment, with the same parser the env
schema uses, so that asking is cheap and does not need the whole environment to be valid:
it is asked on hot paths, and from code that has no injector. The settings behind the
switches still come from `ConfigRepository`, which validates everything at start-up.
*/
const flag = z.stringbool();

const isSet = (name: 'PU_SHARED_API' | 'PU_SHARED_WORKER'): boolean => {
  const raw = process.env[name];
  if (raw === undefined) {
    return false;
  }
  const parsed = flag.safeParse(raw);
  return parsed.success && parsed.data;
};

export const isSharedApi = (): boolean => isSet('PU_SHARED_API');

export const isSharedWorker = (): boolean => isSet('PU_SHARED_WORKER');

const configRepository = new ConfigRepository();

export const sharedSettings = (): SharedSettings => configRepository.getEnv().puShared;

/** The shared API settings. Throws outside shared mode, so a caller cannot use them by accident. */
export const sharedApiSettings = (): SharedApiSettings => {
  const { api } = sharedSettings();
  if (!api) {
    throw new Error('Not running as a shared API');
  }
  return api;
};
