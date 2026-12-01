// When will this person answer? Their quiet hours plus how fast they have been answering lately.

export interface Clock {
  /** minutes from UTC, Seoul is 540 */
  utcOffsetMin: number;
  /** minutes after local midnight; equal values mean no quiet hours */
  quietFrom: number;
  quietTo: number;
}

export const SEOUL: Clock = { utcOffsetMin: 540, quietFrom: 0, quietTo: 450 };

export function localMinutes(ms: number, clock: Clock): number {
  return Math.floor((ms / 60_000 + clock.utcOffsetMin) % 1440 + 1440) % 1440;
}

/** Minutes until the quiet hours end, 0 when the person is awake. */
export function quietLeft(ms: number, clock: Clock): number {
  if (clock.quietFrom === clock.quietTo) return 0;
  const now = localMinutes(ms, clock);
  const into = (now - clock.quietFrom + 1440) % 1440;
  const length = (clock.quietTo - clock.quietFrom + 1440) % 1440;
  return into < length ? length - into : 0;
}

/** Minutes until the quiet hours start; Infinity when there are none. */
export function quietIn(ms: number, clock: Clock): number {
  if (clock.quietFrom === clock.quietTo) return Infinity;
  if (quietLeft(ms, clock) > 0) return 0;
  return (clock.quietFrom - localMinutes(ms, clock) + 1440) % 1440;
}

export function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Awake answer time in minutes: the mean of a log-normal with the median of the last answers (20 at first). */
export function awakeDelay(answers: readonly number[]): number {
  const recent = answers.slice(-20);
  const med = recent.length >= 3 ? Math.max(1, median(recent)) : 20;
  return med * 1.65; // mean / median for sigma 1
}

export function expectedDelay(ms: number, clock: Clock, answers: readonly number[]): number {
  const awake = awakeDelay(answers);
  const asleep = quietLeft(ms, clock);
  if (asleep > 0) return Math.min(480, asleep + awake);
  const bedtime = quietIn(ms, clock);
  if (bedtime < awake) return Math.min(480, bedtime + ((clock.quietTo - clock.quietFrom + 1440) % 1440) + awake);
  return Math.min(480, awake);
}
