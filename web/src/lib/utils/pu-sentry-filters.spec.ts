import { sentryEnvironment, shouldDropSentryEvent } from '#lib/utils/pu-sentry-filters.ts';
import type { ErrorEvent } from '@sentry/sveltekit';

type Frame = { filename?: string; abs_path?: string };

const event = (type: string, value: string, frames?: Frame[]) =>
  ({
    type: undefined,
    exception: { values: [{ type, value, stacktrace: frames ? { frames } : undefined }] },
  }) as ErrorEvent;

const appFrame = {
  filename: '/_app/immutable/chunks/abc.js',
  abs_path: 'https://example.test/_app/immutable/chunks/abc.js',
};

// PixelUnion: browser errors that are not bugs in this app are not sent to Sentry.
describe('shouldDropSentryEvent', () => {
  it.each(['The operation was aborted. ', 'Fetch is aborted', 'signal is aborted without reason'])(
    'drops AbortError (%s)',
    (message) => {
      expect(shouldDropSentryEvent(event('AbortError', message, [appFrame]))).toBe(true);
    },
  );

  it.each([
    "undefined is not an object (evaluating 'window.ethereum.selectedAddress = undefined')",
    "undefined is not an object (evaluating 'window.ethereum.emit')",
    "Cannot read properties of undefined (reading 'request') at window.ethereum",
  ])('drops errors from injected wallet scripts (%s)', (message) => {
    expect(shouldDropSentryEvent(event('TypeError', message))).toBe(true);
  });

  it.each([
    'chrome-extension://abcdef/content.js',
    'moz-extension://1234-5678/inject.js',
    'safari-web-extension://ABCD/script.js',
    'safari-extension://com.example/script.js',
  ])('drops errors thrown in extension code (%s)', (url) => {
    expect(shouldDropSentryEvent(event('TypeError', 'x is not a function', [appFrame, { abs_path: url }]))).toBe(true);
  });

  it('keeps an app error that merely passed through an extension wrapper', () => {
    const frames = [{ abs_path: 'chrome-extension://abcdef/wrap.js' }, appFrame];
    expect(shouldDropSentryEvent(event('TypeError', 'x is not a function', frames))).toBe(false);
  });

  it('keeps ordinary app errors', () => {
    expect(
      shouldDropSentryEvent(event('TypeError', "Cannot read properties of undefined (reading 'id')", [appFrame])),
    ).toBe(false);
    expect(shouldDropSentryEvent(event('TimeoutError', 'signal timed out', [appFrame]))).toBe(false);
  });

  it('keeps events without an exception', () => {
    expect(shouldDropSentryEvent({ type: undefined, message: 'hello' } as ErrorEvent)).toBe(false);
  });
});

describe('sentryEnvironment', () => {
  it.each(['localhost', '127.0.0.1', '[::1]', 'immich.localhost', 'nas.local'])('reports %s as development', (host) => {
    expect(sentryEnvironment(host)).toBe('development');
  });

  it('leaves other hosts to the default environment', () => {
    expect(sentryEnvironment('photos.example.com')).toBeUndefined();
  });
});
