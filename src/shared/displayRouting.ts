import type { DisplayInfo, MirrorStatus } from './types';

type ScreenInfo = Pick<DisplayInfo, 'id' | 'label' | 'bounds' | 'workArea' | 'scaleFactor'> & { internal: boolean };

export function describeDisplays(
  screens: ScreenInfo[], consoleScreen: ScreenInfo, primaryId: number, liveId: number | null,
  mirrorStatus: MirrorStatus = 'unknown',
): DisplayInfo[] {
  const displays = screens.filter((d) => d.id !== -1 && d.bounds.width > 0 && d.bounds.height > 0)
    .map((d, idx) => ({
      id: d.id,
      mirrorStatus,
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

export function displayNotice(displays: DisplayInfo[]) {
  const separate = displays.some((display) => !display.isConsoleDisplay);
  const mirrored = displays.some((display) => display.mirrorStatus === 'mirrored');
  if (mirrored) {
    return {
      mirrored,
      label: 'Display mirroring active',
      detail: separate
        ? 'Some displays duplicate the same desktop. A separate audience output is also available.'
        : 'The audience can see the console. Choose Extend in Windows or Extended Display on Mac to show only the slides.',
    };
  }
  if (!displays.length) return { mirrored, label: 'Checking displays', detail: 'Checking available desktops.' };
  if (separate) return { mirrored, label: 'Separate audience output', detail: 'A separate desktop is available for the audience.' };
  return {
    mirrored,
    label: displays[0].mirrorStatus === 'unknown' ? 'Mirroring unconfirmed' : 'One desktop visible',
    detail: displays[0].mirrorStatus === 'unknown'
      ? 'The app sees one desktop and could not confirm mirroring. A connected projector may be showing the console.'
      : 'The OS reports one desktop for presentation. A projector duplicating the signal through a splitter may still show the console.',
  };
}
