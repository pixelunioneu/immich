import { installKeydownGuard, normalizeKeydownEvent } from '#lib/utils/pu-keydown-guard.ts';
import { matchesShortcut } from '@immich/ui';

// PixelUnion: keydown events without `key` (autofill, extensions) must not crash the shortcut matcher.
describe('keydown guard', () => {
  it('gives a keydown event without key an empty key that matches no shortcut', () => {
    const event = new Event('keydown') as KeyboardEvent;
    expect(() => matchesShortcut(event, { key: 'k' })).toThrow();

    normalizeKeydownEvent(event);

    expect(event.key).toBe('');
    expect(matchesShortcut(event, { key: 'k' })).toBe(false);
  });

  it('leaves real keyboard events alone', () => {
    const event = new KeyboardEvent('keydown', { key: 'K' });

    normalizeKeydownEvent(event);

    expect(event.key).toBe('K');
    expect(matchesShortcut(event, { key: 'k' })).toBe(true);
  });

  it('normalizes the event before bubbling listeners see it', () => {
    const target = new EventTarget() as unknown as Window;
    installKeydownGuard(target);
    let seen: unknown = 'not called';
    target.addEventListener('keydown', (event) => (seen = (event as KeyboardEvent).key));

    target.dispatchEvent(new Event('keydown'));

    expect(seen).toBe('');
  });
});
