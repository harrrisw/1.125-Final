import { z } from "zod";
import { COMMUNITY } from "@/lib/config";
import { haversineKm, type LatLng, type TimeWindow } from "@/lib/matcher/filters";
import { DAY_KEYS, type Candidate, type OpeningHours, type TravelMode, type Visit } from "@/lib/types";
import { addDays, localClock, zonedTime, type LocalDate } from "@/lib/when";

/**
 * Can someone actually go? For the time asked about, this checks that a place
 * is open long enough once they could get there, that they can get there and
 * back (walking, or by transit while it runs), and that the trip fits the free
 * time they mentioned. Options that fail are never offered.
 *
 * Everything here is an estimate from straight-line distance and published
 * hours, made to drop the clearly impossible (a museum after closing, a dusk
 * park at night, a 50-minute trip in a 60-minute gap), not to plan a route.
 */

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/, "use HH:MM");
const DaySpans = z.array(z.tuple([HHMM, HHMM])).optional();

export const OpeningHoursSchema: z.ZodType<OpeningHours> = z.object({
  weekly: z
    .object({
      sun: DaySpans,
      mon: DaySpans,
      tue: DaySpans,
      wed: DaySpans,
      thu: DaySpans,
      fri: DaySpans,
      sat: DaySpans,
    })
    .optional(),
  daylight: z.boolean().optional(),
});

/** Hours read from the database: anything malformed counts as "not known". */
export function parseOpeningHours(value: unknown): OpeningHours | null {
  if (value === null || value === undefined) return null;
  const parsed = OpeningHoursSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

// --- sunrise and sunset ---------------------------------------------------------

const RAD = Math.PI / 180;
const sin = (deg: number) => Math.sin(deg * RAD);
const cos = (deg: number) => Math.cos(deg * RAD);

/**
 * Sunrise and sunset on a local date, in epoch ms, from the standard sunrise
 * equation. Within a few minutes of published times, which is plenty for
 * "is the park still open".
 */
export function sunTimes(date: LocalDate, where: LatLng): { rise: number; set: number } {
  const julianNoon = Date.UTC(date.year, date.month - 1, date.day, 12) / 86_400_000 + 2_440_587.5;
  const n = Math.round(julianNoon - 2_451_545 + 0.0008);
  const meanSolar = n - where.lng / 360;
  const anomaly = (357.5291 + 0.98560028 * meanSolar) % 360;
  const center = 1.9148 * sin(anomaly) + 0.02 * sin(2 * anomaly) + 0.0003 * sin(3 * anomaly);
  const longitude = (anomaly + center + 180 + 102.9372) % 360;
  const transit = 2_451_545 + meanSolar + 0.0053 * sin(anomaly) - 0.0069 * sin(2 * longitude);
  const sinDeclination = sin(longitude) * sin(23.4397);
  const cosDeclination = Math.cos(Math.asin(sinDeclination));
  const cosHourAngle =
    (sin(-0.833) - sin(where.lat) * sinDeclination) / (cos(where.lat) * cosDeclination);
  const hourAngle = Math.acos(Math.min(1, Math.max(-1, cosHourAngle))) / RAD;
  const toMs = (julian: number) => (julian - 2_440_587.5) * 86_400_000;
  return { rise: toMs(transit - hourAngle / 360), set: toMs(transit + hourAngle / 360) };
}

// --- opening hours ----------------------------------------------------------------

export interface Interval {
  start: number;
  end: number;
}

const minutesOf = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};

/** The instant of a local date plus some minutes (which may run into the next day). */
function localInstant(date: LocalDate, minutes: number): number {
  const day = addDays(date, Math.floor(minutes / 1440));
  const rest = minutes % 1440;
  return zonedTime(day, Math.floor(rest / 60), COMMUNITY.timezone, rest % 60).getTime();
}

const dayNumber = (date: LocalDate) => Date.UTC(date.year, date.month - 1, date.day) / 86_400_000;
const weekdayOf = (date: LocalDate) => new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();

/** True when the hours restrict anything at all. */
export function hasHours(hours: OpeningHours | null | undefined): hours is OpeningHours {
  return !!hours && (hours.weekly !== undefined || hours.daylight === true);
}

/** When a place is open between two instants, as sorted, merged intervals. */
export function openIntervals(hours: OpeningHours, from: number, to: number, where: LatLng): Interval[] {
  const spans: Interval[] = [];
  const last = dayNumber(localClock(new Date(to)).date);
  // Start a day early: last night's hours can run past midnight into `from`.
  for (
    let day = addDays(localClock(new Date(from)).date, -1);
    dayNumber(day) <= last;
    day = addDays(day, 1)
  ) {
    const daySpans = hours.weekly
      ? (hours.weekly[DAY_KEYS[weekdayOf(day)]] ?? []).map(([open, close]) => {
          const o = minutesOf(open);
          let c = minutesOf(close);
          if (c <= o) c += 1440;
          return { start: localInstant(day, o), end: localInstant(day, c) };
        })
      : [{ start: localInstant(day, 0), end: localInstant(day, 1440) }];

    const sun = hours.daylight ? sunTimes(day, where) : null;
    for (const span of daySpans) {
      const start = sun ? Math.max(span.start, sun.rise) : span.start;
      const end = sun ? Math.min(span.end, sun.set) : span.end;
      if (end > start) spans.push({ start, end });
    }
  }

  spans.sort((a, b) => a.start - b.start);
  const merged: Interval[] = [];
  for (const span of spans) {
    const prev = merged.at(-1);
    if (prev && span.start <= prev.end) prev.end = Math.max(prev.end, span.end);
    else merged.push({ ...span });
  }
  return merged.filter((s) => s.end > from && s.start < to);
}

/** The first time in [earliest, latest] the place is open for `stayMs` straight. */
export function firstSlot(
  intervals: Interval[],
  earliest: number,
  latest: number,
  stayMs: number,
): Interval | null {
  for (const span of intervals) {
    const start = Math.max(span.start, earliest);
    if (start > latest) return null;
    if (start + stayMs <= span.end) return { start, end: span.end };
  }
  return null;
}

// --- travel -----------------------------------------------------------------------

const WALK_KMH = 4.8;
/** Streets are not straight lines. */
const DETOUR = 1.3;
/** Door to door on the T and buses, stops included. */
const TRANSIT_KMH = 20;
/** Walking to the stop, waiting, and walking from the stop. */
const TRANSIT_OVERHEAD_MIN = 12;
/** Longer than this on foot is not a practical way to go. */
export const MAX_WALK_MIN = 45;
/** The T and most buses run from about 5:30 AM to 12:30 AM. */
const TRANSIT_FIRST_MIN = 5 * 60 + 30;
const TRANSIT_LAST_MIN = 30;

export function transitRunning(at: number): boolean {
  const { minutes } = localClock(new Date(at));
  return minutes >= TRANSIT_FIRST_MIN || minutes <= TRANSIT_LAST_MIN;
}

/** The next time the trains start again, at or after `at`. */
function nextTransitStart(at: number): number {
  if (transitRunning(at)) return at;
  const { date, minutes } = localClock(new Date(at));
  const day = minutes > TRANSIT_LAST_MIN && minutes < TRANSIT_FIRST_MIN ? date : addDays(date, 1);
  return localInstant(day, TRANSIT_FIRST_MIN);
}

export interface Leg {
  minutes: number;
  mode: TravelMode;
}

/** The quicker of walking and transit for a straight-line distance, or null if neither works then. */
export function travelLeg(km: number, at: number): Leg | null {
  const walk = Math.max(1, Math.round(((km * DETOUR) / WALK_KMH) * 60));
  const transit = transitRunning(at)
    ? Math.round(TRANSIT_OVERHEAD_MIN + ((km * DETOUR) / TRANSIT_KMH) * 60)
    : null;
  const options: Leg[] = [];
  if (walk <= MAX_WALK_MIN) options.push({ minutes: walk, mode: "walk" });
  if (transit !== null) options.push({ minutes: transit, mode: "transit" });
  if (options.length === 0) return null;
  return options.reduce((best, leg) => (leg.minutes < best.minutes ? leg : best));
}

// --- putting it together -------------------------------------------------------------

/** Assumed length of a visit when the catalog does not say. */
const DEFAULT_VISIT_MIN = 60;
/** A place must stay open at least this long after you arrive (or the whole visit, if shorter). */
const MIN_OPEN_STAY_MIN = 60;
/** Out of a stated amount of free time, at least this much must be left for being there. */
const MIN_STAY_IN_BUDGET_MIN = 20;
/** Arriving this late for an event or plan still counts. */
const EVENT_GRACE_MIN = 10;

export interface VisitContext {
  window: TimeWindow;
  /** Where people set out from: the community's center unless the search says otherwise. */
  origin: LatLng;
  /** The free time the person mentioned, in minutes, if any. */
  timeBudgetMinutes: number | null;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** How someone could visit this option in the window, or null if they could not. */
export function planVisit(c: Candidate, ctx: VisitContext): Visit | null {
  const from = ctx.window.from.getTime();
  const to = ctx.window.to.getTime();
  const km = c.lat !== null && c.lng !== null ? haversineKm(ctx.origin, { lat: c.lat, lng: c.lng }) : null;

  // Getting there: leave at the start of the window, or once the trains run again.
  let depart = from;
  let out: Leg | null = null;
  if (km !== null) {
    out = travelLeg(km, depart);
    if (!out) {
      depart = nextTransitStart(from);
      out = depart <= to ? travelLeg(km, depart) : null;
    }
    if (!out) return null;
  }
  const earliest = depart + (out?.minutes ?? 0) * 60_000;

  const duration = c.durationMinutes ?? DEFAULT_VISIT_MIN;
  const stayMs = Math.min(duration, MIN_OPEN_STAY_MIN) * 60_000;
  let arrive: number;
  let openUntil: number | null = null;

  if (c.startsAt) {
    // Events and open plans start when they start; you need to make it in time.
    arrive = new Date(c.startsAt).getTime();
    if (earliest > arrive + EVENT_GRACE_MIN * 60_000) return null;
  } else if (hasHours(c.openingHours)) {
    const where = c.lat !== null && c.lng !== null ? { lat: c.lat, lng: c.lng } : COMMUNITY.center;
    const intervals = openIntervals(c.openingHours, earliest, to + stayMs, where);
    const slot = firstSlot(intervals, earliest, to, stayMs);
    if (!slot) return null;
    arrive = slot.start;
    openUntil = slot.end;
  } else {
    if (earliest > to) return null;
    arrive = earliest;
  }

  // Getting back: after midnight, a far place can leave you stranded.
  if (km !== null && !travelLeg(km, arrive + stayMs)) return null;

  if (ctx.timeBudgetMinutes !== null) {
    const needed = 2 * (out?.minutes ?? 0) + Math.min(duration, MIN_STAY_IN_BUDGET_MIN);
    if (needed > ctx.timeBudgetMinutes) return null;
  }

  return {
    arrive: iso(arrive),
    openUntil: openUntil === null ? null : iso(openUntil),
    travelMinutes: out?.minutes ?? null,
    travelMode: out?.mode ?? null,
  };
}

/** Keeps the options someone could actually visit, each with its visit attached. */
export function withVisits(candidates: Candidate[], ctx: VisitContext): Candidate[] {
  const kept: Candidate[] = [];
  for (const c of candidates) {
    const visit = planVisit(c, ctx);
    if (visit) kept.push({ ...c, visit });
  }
  return kept;
}

/**
 * For browsing (Explore): is the place open for a while at some point in the
 * window? No travel check, since Explore does not know where you are going from.
 */
export function openSometimeIn(c: Candidate, window: { from: Date; to: Date }): boolean {
  if (!hasHours(c.openingHours)) return true;
  const stayMs = Math.min(c.durationMinutes ?? DEFAULT_VISIT_MIN, MIN_OPEN_STAY_MIN) * 60_000;
  const where = c.lat !== null && c.lng !== null ? { lat: c.lat, lng: c.lng } : COMMUNITY.center;
  const from = window.from.getTime();
  const to = window.to.getTime();
  return firstSlot(openIntervals(c.openingHours, from, to + stayMs, where), from, to, stayMs) !== null;
}
