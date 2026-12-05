import z from 'zod';

/**
PixelUnion: which server events cross the tenant event channels, and in which direction.

A shared API never reconfigures or restarts on behalf of a tenant, so of everything a worker
can say only the answers to HLS requests are accepted, and each is checked for the exact
shape the API reads. Towards a worker the API sends only the HLS requests.
*/

const sessionId = z.string().min(1).max(128);
const index = z.number().int().min(0).max(1_000_000);
const error = z.string().max(4096);

/** Events a tenant's worker may send to the API, with the arguments each takes. */
export const WORKER_TO_API_EVENTS = {
  HlsSessionResult: z.tuple([z.strictObject({ sessionId, error: error.optional() })]),
  HlsSegmentResult: z.tuple([
    z.strictObject({ sessionId, variantIndex: index, segmentIndex: index, error: error.optional() }),
  ]),
  HlsSessionEnd: z.tuple([z.strictObject({ sessionId })]),
} as const;

export type WorkerToApiEvent = keyof typeof WORKER_TO_API_EVENTS;

export const isWorkerToApiEvent = (event: string): event is WorkerToApiEvent =>
  Object.hasOwn(WORKER_TO_API_EVENTS, event);

/** Events the API may send to a tenant's worker. */
export const API_TO_WORKER_EVENTS: ReadonlySet<string> = new Set([
  'HlsSessionRequest',
  'HlsHeartbeat',
  'HlsSegmentRequest',
  'HlsSessionEnd',
]);
