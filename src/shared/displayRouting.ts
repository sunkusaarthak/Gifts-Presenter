import type { DisplayInfo } from './types';

type ScreenInfo = Pick<DisplayInfo, 'id' | 'label' | 'bounds' | 'workArea' | 'scaleFactor'> & { internal: boolean };

export function describeDisplays(
  screens: ScreenInfo[], consoleScreen: ScreenInfo, primaryId: number, liveId: number | null,
): DisplayInfo[] {
  const displays = screens.filter((d) => d.id !== -1 && d.bounds.width > 0 && d.bounds.height > 0)
    .map((d, idx) => ({
      id: d.id,
      label: d.label || (d.internal ? 'Built-in Display' : `Display ${idx + 1}`),
      bounds: d.bounds,
      workArea: d.workArea,
      isPrimary: d.id === primaryId,
      isConsoleDisplay: d.id === consoleScreen.id ||
        (d.bounds.x === consoleScreen.bounds.x && d.bounds.y === consoleScreen.bounds.y),
      scaleFactor: d.scaleFactor,
    }));

  // Keep automatic routing on the live screen when the OS reorders its display list.
  return liveId === null ? displays : displays.sort((a, b) => Number(b.id === liveId) - Number(a.id === liveId));
}

/** Pick an audience screen from the displays visible to this console window. */
export function selectAudienceDisplay<T extends { id: number; isConsoleDisplay: boolean }>(
  displays: T[],
  preferredId?: number | null,
): T | null {
  const candidates = displays.filter((display) => !display.isConsoleDisplay);
  return candidates.find((display) => display.id === preferredId) ?? candidates[0] ?? null;
}
