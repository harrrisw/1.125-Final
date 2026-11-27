import { COMMUNITY } from "@/lib/config";

/** "Sat 2:00 PM" in the pilot community's timezone, the same on server and client. */
export function formatWhen(iso: string | null): string | null {
  if (!iso) return null;
  return new Intl.DateTimeFormat("en-US", {
    timeZone: COMMUNITY.timezone,
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso));
}

/** "5 PM" or "9:30 PM" in the pilot community's timezone. */
export function formatClock(iso: string): string {
  const date = new Date(iso);
  const minutes = new Intl.DateTimeFormat("en-US", {
    timeZone: COMMUNITY.timezone,
    minute: "2-digit",
  }).format(date);
  return new Intl.DateTimeFormat("en-US", {
    timeZone: COMMUNITY.timezone,
    hour: "numeric",
    ...(Number(minutes) === 0 ? {} : { minute: "2-digit" }),
  }).format(date);
}

/** "about 20 min by transit", "a 10-minute walk". */
export function formatTravel(minutes: number | null | undefined, mode: "walk" | "transit" | null | undefined): string | null {
  if (minutes === null || minutes === undefined || !mode) return null;
  return mode === "walk" ? `a ${minutes}-minute walk` : `about ${minutes} min by transit`;
}

/** "Open until 5 PM · about 20 min by transit", from what the matcher checked. */
export function formatVisit(visit: {
  openUntil?: string | null;
  travelMinutes?: number | null;
  travelMode?: "walk" | "transit" | null;
}): string | null {
  const parts = [
    visit.openUntil ? `Open until ${formatClock(visit.openUntil)}` : null,
    formatTravel(visit.travelMinutes, visit.travelMode),
  ].filter(Boolean);
  if (parts.length === 0) return null;
  const text = parts.join(" · ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "Hours checked Nov 26", or a prompt to check when nobody has. */
export function formatHoursChecked(checkedAt: string | null | undefined, note?: string | null): string {
  const base = checkedAt ? `Hours checked ${formatDay(checkedAt)}` : "Hours not checked yet: confirm before you go";
  return note ? `${base} · ${note}` : base;
}

export function formatDay(iso: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: COMMUNITY.timezone,
    month: "short",
    day: "numeric",
  }).format(new Date(iso));
}
