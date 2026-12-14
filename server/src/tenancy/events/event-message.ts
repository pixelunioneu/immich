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

/** Deepest nesting accepted anywhere in a message. Real events nest a handful of levels. */
export const MAX_EVENT_DEPTH = 32;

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

/** Walks without recursion: the point is to refuse a payload that would overflow the stack of whatever recurses next. */
const nestsDeeperThan = (root: unknown, limit: number): boolean => {
  const stack: [unknown, number][] = [[root, 1]];
  while (stack.length > 0) {
    const [value, depth] = stack.pop()!;
    if (typeof value !== 'object' || value === null) {
      continue;
    }
    if (depth > limit) {
      return true;
    }
    for (const child of Object.values(value)) {
      stack.push([child, depth + 1]);
    }
  }
  return false;
};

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

  if (nestsDeeperThan(json, MAX_EVENT_DEPTH)) {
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
