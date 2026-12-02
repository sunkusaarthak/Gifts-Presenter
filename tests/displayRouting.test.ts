import { describe, expect, it } from 'vitest';
import { selectAudienceDisplay } from '../src/shared/displayRouting';

const laptop = { id: 2, isPrimary: false, isConsoleDisplay: true };
const projector = { id: 1, isPrimary: true, isConsoleDisplay: false };
const tv = { id: 3, isPrimary: false, isConsoleDisplay: false };

describe('audience display selection', () => {
  it('uses the projector even when the OS makes it primary', () => {
    expect(selectAudienceDisplay([laptop, projector])).toBe(projector);
  });

  it('honors a connected preference and skips unavailable or console screens', () => {
    const displays = [laptop, projector, tv];
    expect(selectAudienceDisplay(displays, tv.id)).toBe(tv);
    expect(selectAudienceDisplay(displays, 99)).toBe(projector);
    expect(selectAudienceDisplay(displays, laptop.id)).toBe(projector);
  });

  it('falls back to a floating preview when only the console remains', () => {
    expect(selectAudienceDisplay([laptop], projector.id)).toBeNull();
  });
});
