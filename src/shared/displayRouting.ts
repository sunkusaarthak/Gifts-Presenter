/** Pick an audience screen from the displays visible to this console window. */
export function selectAudienceDisplay<T extends { id: number; isConsoleDisplay: boolean }>(
  displays: T[],
  preferredId?: number | null,
): T | null {
  const candidates = displays.filter((display) => !display.isConsoleDisplay);
  return candidates.find((display) => display.id === preferredId) ?? candidates[0] ?? null;
}
