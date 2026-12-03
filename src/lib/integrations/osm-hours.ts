import { DAY_KEYS, type DayKey, type OpeningHours } from "@/lib/types";

/**
 * Reads the common forms of OpenStreetMap's opening_hours tag into the
 * catalog's weekly hours:
 *
 *   "Mo-Fr 08:00-18:00; Sa,Su 09:00-17:00"   "Tu-Su 10:00-17:00; Mo off"
 *   "11:00-23:00"   "24/7"   "Mo-Th 12:00-22:00, Fr-Sa 12:00-01:00"
 *
 * Rules apply in order, and a later rule replaces an earlier one for the
 * days it names, as in the OpenStreetMap specification. Holiday rules
 * ("PH off", "Dec 25 off") are left out, because the weekly hours describe a
 * regular week. Anything else this does not understand (seasons, week
 * numbers, sunrise, "by appointment") makes the whole value unknown rather
 * than wrong: the matcher then does not filter on hours at all.
 */

const OSM_DAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"] as const;
const DAY_TOKEN = /^(Su|Mo|Tu|We|Th|Fr|Sa)$/;
const MONTH = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
/** Hours for holidays only ("PH off", "PH 10:00-14:00"). */
const HOLIDAY_RULE = /^(PH|SH)(\s|$)/;
/** A rule for particular dates ("Dec 25 off", "Nov Th[4] off"). */
const DATE_RULE = new RegExp(`^(${MONTH}|easter)\\b`);
/** Syntax this reader does not handle. */
const UNSUPPORTED = new RegExp(`\\b${MONTH}\\b|sunrise|sunset|dawn|dusk|week|\\[|"|\\+|\\|\\|`, "i");

function dayIndex(token: string): number {
  return OSM_DAYS.indexOf(token as (typeof OSM_DAYS)[number]);
}

/** "Mo-Fr", "Sa,Su" or "Fr-Mo" (wrapping) as day keys; null when not a day selector. */
function parseDays(selector: string): DayKey[] | null {
  const days = new Set<DayKey>();
  for (const token of selector.split(",")) {
    if (token === "PH" || token === "SH") continue;
    const range = token.split("-");
    if (range.length === 1) {
      if (!DAY_TOKEN.test(token)) return null;
      days.add(DAY_KEYS[dayIndex(token)]);
      continue;
    }
    if (range.length !== 2 || !DAY_TOKEN.test(range[0]) || !DAY_TOKEN.test(range[1])) return null;
    const to = dayIndex(range[1]);
    for (let i = dayIndex(range[0]); ; i = (i + 1) % 7) {
      days.add(DAY_KEYS[i]);
      if (i === to) break;
    }
  }
  return [...days];
}

/** "9:00" -> "09:00"; null when it is not a clock time. */
function clock(value: string): string | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  if (minutes > 59 || hours > 24 || (hours === 24 && minutes !== 0)) return null;
  return `${String(hours).padStart(2, "0")}:${m[2]}`;
}

/** "10:00-14:00,16:00-20:00" as spans; null when any part is not a plain time range. */
function parseSpans(text: string): [string, string][] | null {
  const spans: [string, string][] = [];
  for (const part of text.split(",")) {
    const [open, close, extra] = part.split("-");
    if (extra !== undefined || !open || !close) return null;
    const from = clock(open);
    const to = clock(close);
    if (!from || !to || from === "24:00") return null;
    // A close at midnight is written "24:00" in the catalog.
    spans.push([from, to === "00:00" ? "24:00" : to]);
  }
  return spans.length > 0 ? spans : null;
}

/**
 * The rules in a value. ";" always starts a new rule. A comma starts one only
 * after a time or "off" and before a day ("Mo-Th 12:00-22:00, Fr-Sa
 * 12:00-01:00"); between days ("Mo, We, Sa") or times it is part of the rule.
 */
function splitRules(value: string): string[] {
  return value
    .split(";")
    .flatMap((rule) => rule.split(/(?<=\d|off|closed)\s*,\s*(?=(?:Mo|Tu|We|Th|Fr|Sa|Su|PH)\b)/))
    .map((rule) => rule.trim().replace(/\s*,\s*/g, ",").replace(/\s+open$/i, ""))
    .filter(Boolean);
}

export function parseOsmOpeningHours(value: string | undefined | null): OpeningHours | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (text === "24/7") return {};

  const weekly: Partial<Record<DayKey, [string, string][]>> = {};
  let understood = false;

  for (const raw of splitRules(text)) {
    // "Jan-Dec" is the whole year, so it adds nothing.
    const rule = raw.replace(/^Jan-Dec\s+/, "");
    if (HOLIDAY_RULE.test(rule)) continue;
    if (DATE_RULE.test(rule)) {
      // A day closed for a holiday is not part of the regular week; seasonal hours are not read.
      if (/\b(off|closed)$/i.test(rule) && !/\d{1,2}:\d{2}/.test(rule)) continue;
      return undefined;
    }
    if (UNSUPPORTED.test(rule)) return undefined;

    const space = rule.indexOf(" ");
    const head = space === -1 ? rule : rule.slice(0, space);
    const tail = space === -1 ? "" : rule.slice(space + 1).trim();

    let days: DayKey[];
    let times: string;
    if (/^\d/.test(head)) {
      days = [...DAY_KEYS];
      times = rule;
    } else {
      const named = parseDays(head);
      if (!named) return undefined;
      days = named;
      times = tail;
    }
    if (days.length === 0) continue;

    if (/^(off|closed)$/i.test(times)) {
      for (const day of days) delete weekly[day];
      understood = true;
      continue;
    }
    const spans = parseSpans(times.replace(/\s+/g, ""));
    if (!spans) return undefined;
    for (const day of days) weekly[day] = spans;
    understood = true;
  }

  if (!understood || Object.keys(weekly).length === 0) return undefined;
  return { weekly };
}
