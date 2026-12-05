import { readFileSync } from 'node:fs';
import { CLIENT_EVENT_POLICY, clientEventAction } from 'src/tenancy/events/client-events.js';

/** The keys of `ClientEventMap`, read from the source: it is a type, so it has no runtime form. */
const clientEventKeys = () => {
  const source = readFileSync('src/repositories/websocket.repository.ts', 'utf8');
  const body = /export interface ClientEventMap \{([\s\S]*?)\n\}/.exec(source)?.[1];
  if (!body) {
    throw new Error('ClientEventMap not found in websocket.repository.ts');
  }
  return body
    .matchAll(/^ {2}([A-Za-z_][A-Za-z0-9_]*)\??:/gm)
    .map((match) => match[1])
    .toArray();
};

describe('client event policy', () => {
  it('finds the events it checks against', () => {
    expect(clientEventKeys().length).toBeGreaterThan(10);
  });

  it('classifies every key of ClientEventMap, with a reason, and nothing else', () => {
    const keys = clientEventKeys().sort();
    expect(Object.keys(CLIENT_EVENT_POLICY).sort()).toEqual(keys);
    for (const key of keys) {
      const entry = CLIENT_EVENT_POLICY[key as keyof typeof CLIENT_EVENT_POLICY];
      expect(['relay', 'local', 'refuse']).toContain(entry.action);
      expect(entry.reason.length).toBeGreaterThan(10);
    }
  });

  it('refuses the restart event: maintenance does not exist on a shared API', () => {
    expect(clientEventAction('AppRestartV1')).toBe('refuse');
  });

  it('keeps the version hello on the replica that made it', () => {
    expect(clientEventAction('on_server_version')).toBe('local');
  });

  it('relays what a worker sends', () => {
    for (const event of ['on_upload_success', 'AssetUploadReadyV2', 'AssetEditReadyV2', 'on_person_thumbnail']) {
      expect(clientEventAction(event)).toBe('relay');
    }
  });

  it('knows nothing of an event that is not in the table, nor of object internals', () => {
    for (const event of ['nope', '', 'toString', '__proto__', 'constructor', 'hasOwnProperty']) {
      expect(clientEventAction(event)).toBeUndefined();
    }
  });
});
