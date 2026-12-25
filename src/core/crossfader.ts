/**
 * How much of a deck gets past the crossfader. Like the normal curve of rekordbox: both decks stay at full volume until just before the end
 * (measured with a real FLX4: at 0.93 nothing is lost yet), and the last millimetre cuts.
 */
export function pastCrossfader(position: number, side: 0 | 1): number {
  const away = Math.max(0, side === 0 ? position : -position);
  return away <= 0.93 ? 1 : away >= 0.98 ? 0 : Math.cos(((away - 0.93) / 0.05) * (Math.PI / 2));
}
