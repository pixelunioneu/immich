import z from 'zod';

/**
PixelUnion: the one message format on the tenant event channels.

Whatever arrives on a channel was put there by a process that may be compromised, so it is
parsed against a strict schema before anything is done with it. The schema has no field for a
tenant on purpose: the receiver takes the tenant from the channel name, and an unknown key
(`tenant`, say) makes the whole message invalid.
*/

export const EVENT_MESSAGE_VERSION = 1;

/** Largest message accepted, in bytes. Real events are a few KiB; this is a ceiling, not a target. */
export const MAX_EVENT_MESSAGE_BYTES = 256 * 1024;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Rooms are named by user and session ids. Anything else, a `:` in particular, is not a room. */
export const isRoomId = (value: unknown): value is string => typeof value === 'string' && UUID_PATTERN.test(value);

export const eventMessageSchema = z.strictObject({
  v: z.literal(EVENT_MESSAGE_VERSION),
  /** The instance that published it, so that it can skip its own echo. */
  origin: z.string().min(1).max(64).optional(),
  kind: z.enum(['client', 'server']),
  event: z.string().min(1).max(64),
  room: z.string().regex(UUID_PATTERN).optional(),
  data: z.array(z.unknown()).max(16),
});

export type TenantEventMessage = z.infer<typeof eventMessageSchema>;

export type ParsedMessage = { ok: true; message: TenantEventMessage } | { ok: false; reason: string };

export const parseEventMessage = (raw: unknown): ParsedMessage => {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'not_text' };
  }
  if (Buffer.byteLength(raw) > MAX_EVENT_MESSAGE_BYTES) {
    return { ok: false, reason: 'too_large' };
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'not_json' };
  }

  // `{"__proto__": ...}` is an own key after JSON.parse, which schema libraries tend to skip over.
  if (typeof json === 'object' && json !== null && Object.hasOwn(json, '__proto__')) {
    return { ok: false, reason: 'invalid_message' };
  }

  const result = eventMessageSchema.safeParse(json);
  return result.success ? { ok: true, message: result.data } : { ok: false, reason: 'invalid_message' };
};

export const encodeEventMessage = (message: TenantEventMessage): string => {
  const raw = JSON.stringify(message);
  if (Buffer.byteLength(raw) > MAX_EVENT_MESSAGE_BYTES) {
    throw new Error(`Event ${message.event} is larger than ${MAX_EVENT_MESSAGE_BYTES} bytes`);
  }
  return raw;
};
