/**
PixelUnion addition: browser autofill and some extensions dispatch `keydown` events that have no `key`.
The shortcut matcher in @immich/ui calls `event.key.toLowerCase()` and throws on those. This capture-phase
listener runs before any shortcut handler and gives such events an empty `key`, which matches no shortcut.
The event itself still propagates as before.
*/
export const normalizeKeydownEvent = (event: Event) => {
  if (typeof (event as Partial<KeyboardEvent>).key !== 'string') {
    Object.defineProperty(event, 'key', { value: '', configurable: true });
  }
};

export const installKeydownGuard = (target: Pick<Window, 'addEventListener'> = globalThis) => {
  target.addEventListener('keydown', normalizeKeydownEvent, { capture: true });
};
