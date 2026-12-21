export type UsedSample = { at: string; usedBytes: number };
export type StorageLevel = "ok" | "warning" | "critical";

const DAY_MS = 24 * 60 * 60_000;
/** How far back the slope looks, and the least history it needs before it says anything. */
export const GROWTH_WINDOW_DAYS = 7;
const MIN_SPAN_MS = DAY_MS;

/**
 * Bytes per day, from a least-squares line through the last 7 days of `usedBytes` (measured back
 * from the newest sample). Null with under 24 h of samples: a short window mostly measures noise.
 */
export function growthPerDay(samples: UsedSample[]): number | null {
  const points = samples
    .map((s) => ({ t: Date.parse(s.at), y: s.usedBytes }))
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.y))
    .sort((a, b) => a.t - b.t);
  if (points.length < 2) return null;
  const newest = points[points.length - 1]!.t;
  const window = points.filter((p) => p.t >= newest - GROWTH_WINDOW_DAYS * DAY_MS);
  if (window.length < 2 || newest - window[0]!.t < MIN_SPAN_MS) return null;

  return slope(window);
}

/** Least-squares bytes per day through the points; null when they share one timestamp. */
function slope(window: { t: number; y: number }[]): number | null {
  const t0 = window[0]!.t;
  const xs = window.map((p) => (p.t - t0) / DAY_MS);
  const n = window.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = window.reduce((a, p) => a + p.y, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i]! - mx) * (window[i]!.y - my);
    den += (xs[i]! - mx) ** 2;
  }
  if (den === 0) return null;
  // `+ 0` turns a negative zero into 0.
  return num / den + 0;
}

/**
 * How far back the short-window slope looks, and the least span it needs. The 7-day slope needs a
 * day of samples before it says anything, which is useless against a disk that fills in hours;
 * this one reacts within a couple of hours, and is only trusted for a near-term projection.
 */
export const SHORT_WINDOW_MS = 6 * 60 * 60_000;
const SHORT_MIN_SPAN_MS = 2 * 60 * 60_000;
/** A short-window projection to full this close, in days, is critical on its own. */
export const SHORT_CRITICAL_DAYS = 1;

/**
 * Bytes per day over the last 6 hours, from at least 2 hours of samples; null otherwise. Noisier
 * than `growthPerDay`, so it only ever raises the level for a fill under a day away.
 */
export function shortGrowthPerDay(samples: UsedSample[]): number | null {
  const points = samples
    .map((s) => ({ t: Date.parse(s.at), y: s.usedBytes }))
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.y))
    .sort((a, b) => a.t - b.t);
  const newest = points[points.length - 1]?.t;
  if (newest === undefined) return null;
  const window = points.filter((p) => p.t >= newest - SHORT_WINDOW_MS);
  if (window.length < 3 || newest - window[0]!.t < SHORT_MIN_SPAN_MS) return null;
  return slope(window);
}

/** Days until the disk is full at the current growth; null when it is not growing or unknown. */
export function daysToFull(freeBytes: number | null, growth: number | null): number | null {
  if (freeBytes === null || growth === null || growth <= 0) return null;
  return freeBytes / growth;
}

export type LevelSettings = {
  warningPercent: number;
  warningDays: number;
  criticalPercent: number;
  criticalDays: number;
};

/**
 * A level applies when either its percent or its days condition holds. Without a disk it is ok.
 * `shortGrowth`, when given, adds one more critical condition: full within a day at the rate of
 * the last few hours.
 */
export function levelFor(
  sample: { usedPercent: number | null; freeBytes: number | null },
  growth: number | null,
  settings: LevelSettings,
  shortGrowth: number | null = null,
): StorageLevel {
  if (sample.usedPercent === null) return "ok";
  const days = daysToFull(sample.freeBytes, growth);
  const shortDays = daysToFull(sample.freeBytes, shortGrowth);
  if (
    sample.usedPercent >= settings.criticalPercent ||
    (days !== null && days <= settings.criticalDays) ||
    (shortDays !== null && shortDays <= SHORT_CRITICAL_DAYS)
  ) {
    return "critical";
  }
  if (
    sample.usedPercent >= settings.warningPercent ||
    (days !== null && days <= settings.warningDays)
  ) {
    return "warning";
  }
  return "ok";
}
