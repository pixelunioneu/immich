import type { ErrorEvent } from '@sentry/sveltekit';

/**
PixelUnion addition: drops browser error events that are not bugs in this app, before they are sent.

- `AbortError`: the app aborts its own requests (a newer request replaces an older one, or a component
  unmounts) and some call sites leave the rejection unhandled. Matched on the exception type, because the
  message differs per browser.
- Wallet extensions and in-app browsers inject scripts that touch `window.ethereum`. Those errors are
  reported with the page itself as the only frame, so they are matched on the message.
- Errors thrown in a browser extension's own code (the frame the error was thrown in is an extension URL).
*/
const EXTENSION_URL = /^(?:chrome|moz|safari-web|safari)-extension:\/\//;
const INJECTED_SCRIPT_MESSAGE = /\bwindow\.ethereum\b/;

export const shouldDropSentryEvent = (event: ErrorEvent): boolean => {
  const exceptions = event.exception?.values ?? [];

  for (const exception of exceptions) {
    if (exception.type === 'AbortError') {
      return true;
    }

    if (exception.value && INJECTED_SCRIPT_MESSAGE.test(exception.value)) {
      return true;
    }

    // Sentry orders frames from outermost to innermost: the last frame is where the error was thrown.
    const thrownIn = exception.stacktrace?.frames?.at(-1);
    const url = thrownIn?.abs_path ?? thrownIn?.filename;
    if (url && EXTENSION_URL.test(url)) {
      return true;
    }
  }

  return false;
};

/** A run on the developer's own machine reports as `development`, not as production. */
export const sentryEnvironment = (hostname: string): string | undefined => {
  const isLocal =
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local');
  return isLocal ? 'development' : undefined;
};
