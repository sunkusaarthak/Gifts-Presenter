import { describe, expect, it } from 'vitest';
import { describeDisplays, displayNotice, selectAudienceDisplay } from '../src/shared/displayRouting';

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

describe('refreshing the display list', () => {
  function screen(id: number, x: number, width = 1600, height = 1000) {
    const bounds = { x, y: 0, width, height };
    return { id, bounds, workArea: bounds, label: '', scaleFactor: 1, internal: false };
  }

  const consoleScreen = screen(4, 0);
  const external = screen(9, -1024, 1024, 768);
  const tv = screen(12, 1600);
  const route = (screens: ReturnType<typeof screen>[], owner = consoleScreen, preferred?: number) =>
    selectAudienceDisplay(describeDisplays(screens, owner, consoleScreen.id, external.id), preferred);

  it('keeps the live screen through reordering, rotation and a third display connecting', () => {
    const rotated = screen(9, -768, 768, 1024);
    expect(route([tv, consoleScreen, rotated])?.bounds).toEqual(rotated.bounds);
    expect(route([tv, consoleScreen, rotated], consoleScreen, tv.id)?.id).toBe(tv.id);
  });

  it('reconciles unplugging, mirroring, moving the console and reconnecting', () => {
    expect(route([consoleScreen, screen(7, 0), screen(-1, -20), screen(11, 800, 0)])).toBeNull();
    expect(route([consoleScreen, tv], consoleScreen, external.id)?.id).toBe(tv.id);
    expect(route([consoleScreen, tv, external], external, external.id)?.isConsoleDisplay).toBe(false);
    expect(route([consoleScreen, tv, external], consoleScreen, external.id)?.id).toBe(external.id);
  });
});

describe('operator mirroring notice', () => {
  const bounds = { x: 0, y: 0, width: 1920, height: 1080 };
  const panel = { id: 1, label: 'Laptop', internal: true, bounds, workArea: bounds, scaleFactor: 1 };
  it('warns about a duplicated console even with only one Electron desktop', () => {
    const displays = describeDisplays([panel], panel, 1, null, 'mirrored');
    expect(displayNotice(displays).detail).toContain('audience can see the console');
    expect(selectAudienceDisplay(displays)).toBeNull();
  });
  it('retains a separate audience output in a mixed setup', () => {
    const extra = { ...panel, id: 2, bounds: { ...bounds, x: 1920 } };
    const displays = describeDisplays([panel, extra], panel, 1, null, 'mirrored');
    expect(displayNotice(displays).mirrored).toBe(true);
    expect(displayNotice(displays).detail).toContain('Some displays duplicate');
    expect(selectAudienceDisplay(displays)?.id).toBe(2);
  });
  it('reports uncertainty after a failed query and distinguishes one visible desktop', () => {
    expect(displayNotice(describeDisplays([panel], panel, 1, null)).label).toBe('Mirroring unconfirmed');
    expect(displayNotice(describeDisplays([panel], panel, 1, null, 'independent')).label).toBe('One desktop visible');
  });
});
