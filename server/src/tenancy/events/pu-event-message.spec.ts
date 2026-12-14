import {
  MAX_EVENT_DEPTH,
  MAX_EVENT_MESSAGE_BYTES,
  encodeEventMessage,
  isRoomId,
  parseEventMessage,
} from 'src/tenancy/events/event-message.js';
import { API_TO_WORKER_EVENTS, WORKER_TO_API_EVENTS, isWorkerToApiEvent } from 'src/tenancy/events/server-events.js';

const ID = '11111111-1111-4111-8111-111111111111';
const message = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    v: 1,
    origin: 'replica-1',
    kind: 'client',
    event: 'on_asset_delete',
    room: ID,
    data: ['x'],
    ...overrides,
  });

const nest = (levels: number) => {
  let value: unknown = 'x';
  for (let i = 0; i < levels; i++) {
    value = [value];
  }
  return value;
};

describe('event messages', () => {
  it('accepts a complete message, and one without origin and room', () => {
    expect(parseEventMessage(message())).toEqual({
      ok: true,
      message: { v: 1, origin: 'replica-1', kind: 'client', event: 'on_asset_delete', room: ID, data: ['x'] },
    });
    expect(parseEventMessage(message({ origin: undefined, room: undefined })).ok).toBe(true);
  });

  it.each([
    ['an unknown key, a tenant in particular', { tenant: 'beta' }],
    ['an unknown key that only looks harmless', { extra: 1 }],
    ['another version', { v: 2 }],
    ['the version as text', { v: '1' }],
    ['no version', { v: undefined }],
    ['another kind', { kind: 'admin' }],
    ['no event', { event: undefined }],
    ['an empty event', { event: '' }],
    ['a very long event', { event: 'e'.repeat(65) }],
    ['a room that is not a UUID', { room: 'private' }],
    ['a room that names a tenant', { room: `t:beta:${ID}` }],
    ['an empty room', { room: '' }],
    ['a room that is not text', { room: 5 }],
    ['an origin that is not text', { origin: 5 }],
    ['an empty origin', { origin: '' }],
    ['data that is not a list', { data: 'x' }],
    ['no data', { data: undefined }],
    ['too many arguments', { data: Array.from({ length: 17 }, () => 0) }],
  ])('rejects %s', (_name, overrides) => {
    expect(parseEventMessage(message(overrides)).ok).toBe(false);
  });

  it.each([
    ['text that is not JSON', 'nope'],
    ['an empty string', ''],
    ['a list', '[]'],
    ['null', 'null'],
    ['a number', '5'],
    ['a string', '"x"'],
    ['not text at all', 5],
    ['a prototype key', '{"__proto__":{"tenant":"beta"},"v":1,"kind":"client","event":"a","data":[]}'],
  ])('rejects %s', (_name, raw) => {
    expect(parseEventMessage(raw).ok).toBe(false);
  });

  it('rejects a message over the size cap, and says why', () => {
    const raw = message({ data: ['x'.repeat(MAX_EVENT_MESSAGE_BYTES)] });
    expect(parseEventMessage(raw)).toEqual({ ok: false, reason: 'too_large' });
    expect(() =>
      encodeEventMessage({ v: 1, kind: 'client', event: 'e', data: ['x'.repeat(MAX_EVENT_MESSAGE_BYTES)] }),
    ).toThrow(/larger than/);
  });

  it('rejects data nested deeper than the limit, however deep, without overflowing the stack', () => {
    // the message object and the data list are two levels already
    expect(parseEventMessage(message({ data: [nest(MAX_EVENT_DEPTH - 3)] })).ok).toBe(true);
    expect(parseEventMessage(message({ data: [nest(MAX_EVENT_DEPTH)] }))).toEqual({
      ok: false,
      reason: 'invalid_message',
    });
    const deep = `{"v":1,"kind":"client","event":"e","data":[${'['.repeat(100_000)}${']'.repeat(100_000)}]}`;
    expect(parseEventMessage(deep)).toEqual({ ok: false, reason: 'invalid_message' });
  });

  it('round-trips what it encodes', () => {
    const original = {
      v: 1 as const,
      origin: 'o',
      kind: 'server' as const,
      event: 'HlsSessionEnd',
      data: [{ sessionId: 'a' }],
    };
    expect(parseEventMessage(encodeEventMessage(original))).toEqual({ ok: true, message: original });
  });

  it('only calls a UUID a room', () => {
    expect(isRoomId(ID)).toBe(true);
    expect(isRoomId(ID.toUpperCase())).toBe(true);
    for (const value of [`${ID}:x`, `t:alpha:${ID}`, 'private', '', 5, undefined, `${ID}\n`, ` ${ID}`]) {
      expect(isRoomId(value)).toBe(false);
    }
  });
});

describe('server events across the channels', () => {
  it('accepts from a worker only the answers to HLS requests', () => {
    expect(Object.keys(WORKER_TO_API_EVENTS).sort()).toEqual(['HlsSegmentResult', 'HlsSessionEnd', 'HlsSessionResult']);
    for (const event of ['ConfigUpdate', 'AppRestart', 'LibraryCreate', 'HlsSessionRequest', 'toString', '__proto__']) {
      expect(isWorkerToApiEvent(event)).toBe(false);
    }
  });

  it('sends a worker only the HLS requests', () => {
    expect([...API_TO_WORKER_EVENTS].sort()).toEqual([
      'HlsHeartbeat',
      'HlsSegmentRequest',
      'HlsSessionEnd',
      'HlsSessionRequest',
    ]);
  });

  it('checks the arguments of what a worker sends', () => {
    const { HlsSessionResult, HlsSegmentResult, HlsSessionEnd } = WORKER_TO_API_EVENTS;
    expect(HlsSessionResult.safeParse([{ sessionId: 's' }]).success).toBe(true);
    expect(HlsSessionResult.safeParse([{ sessionId: 's', error: 'e' }]).success).toBe(true);
    expect(HlsSegmentResult.safeParse([{ sessionId: 's', variantIndex: 0, segmentIndex: 3 }]).success).toBe(true);
    expect(HlsSessionEnd.safeParse([{ sessionId: 's' }]).success).toBe(true);

    for (const args of [
      [],
      [{}],
      [{ sessionId: 5 }],
      [{ sessionId: 's', tenant: 'beta' }],
      [{ sessionId: 's' }, 1],
      ['s'],
    ]) {
      expect(HlsSessionEnd.safeParse(args).success).toBe(false);
    }
    expect(HlsSegmentResult.safeParse([{ sessionId: 's', variantIndex: -1, segmentIndex: 0 }]).success).toBe(false);
    expect(HlsSegmentResult.safeParse([{ sessionId: 's', variantIndex: 0, segmentIndex: 1.5 }]).success).toBe(false);
  });
});
