import { nearestNeighbourhood } from "@/lib/areas";
import { COMMUNITY } from "@/lib/config";
import type { ActivityInput, ActivitySource } from "@/lib/integrations/sources";
import { localToday } from "@/lib/when";
import { USER_AGENT } from "@/lib/web/agent";

/**
 * Dated events from university calendars that publish the open Localist API
 * (/api/2/events, no key): MIT, Northeastern and Boston College. Only events
 * a student from any school could walk into are kept: in person, open to the
 * public, and not academic business such as seminars, thesis defences or
 * information sessions.
 */

export interface Campus {
  key: string;
  name: string;
  host: string;
  /** Used when an event gives no place of its own. */
  address: string;
  lat: number;
  lng: number;
}

export const CAMPUSES: Campus[] = [
  { key: "mit", name: "MIT", host: "calendar.mit.edu", address: "77 Massachusetts Ave, Cambridge", lat: 42.3592, lng: -71.0935 },
  { key: "northeastern", name: "Northeastern", host: "calendar.northeastern.edu", address: "360 Huntington Ave, Boston", lat: 42.3398, lng: -71.0892 },
  { key: "bc", name: "Boston College", host: "events.bc.edu", address: "140 Commonwealth Ave, Chestnut Hill", lat: 42.3355, lng: -71.1685 },
];

const DAYS_AHEAD = 14;
const PER_PAGE = 100;
const MAX_PAGES = 6;

interface LocalistInstance {
  id: number;
  start: string;
  end?: string | null;
  all_day?: boolean;
}

export interface LocalistEvent {
  id: number;
  title: string;
  url?: string | null;
  localist_url?: string | null;
  description_text?: string | null;
  location_name?: string | null;
  room_number?: string | null;
  address?: string | null;
  geo?: { latitude?: string | number | null; longitude?: string | number | null; street?: string | null; city?: string | null } | null;
  experience?: string | null;
  private?: boolean | null;
  status?: string | null;
  free?: boolean | null;
  ticket_cost?: string | null;
  keywords?: string[] | null;
  tags?: string[] | null;
  filters?: Record<string, { name: string }[] | undefined> | null;
  custom_fields?: Record<string, unknown> | null;
  event_instances?: { event_instance: LocalistInstance }[] | null;
}

/** Mood attributes by kind of event, tried in order against the event's types, then its title. */
const PROFILES: { match: RegExp; category: string; tags: string[]; energy: number; noise: number; duration: number }[] = [
  { match: /\bfilm|screening|movie|cinema/i, category: "Film", tags: ["film", "screening", "movies"], energy: 1, noise: 2, duration: 120 },
  { match: /music|concert|recital|choir|chorus|orchestra|jazz|symphony|a cappella|ensemble/i, category: "Music", tags: ["music", "live music", "concert"], energy: 3, noise: 3, duration: 90 },
  { match: /theat|dance|perform|comedy|improv|opera|stage/i, category: "Performance", tags: ["performance", "theatre", "show"], energy: 3, noise: 3, duration: 120 },
  { match: /exhibit|gallery|museum|visual art|\bart\b|arts & humanities|arts\/music/i, category: "Art", tags: ["art", "exhibition", "galleries"], energy: 2, noise: 1, duration: 75 },
  { match: /athletic|sport|recreation|\bvs\.?\s|basketball|hockey|volleyball|soccer|football|swim|fencing|squash/i, category: "Sports", tags: ["sports", "game", "watch"], energy: 4, noise: 4, duration: 120 },
  { match: /yoga|meditat|mindful|wellness|tai chi|capoeira|fitness/i, category: "Wellness", tags: ["wellness", "calm", "movement"], energy: 2, noise: 1, duration: 60 },
  { match: /\btour\b|\bwalk/i, category: "Tour", tags: ["tour", "walk"], energy: 2, noise: 2, duration: 60 },
  { match: /book|reading|poetry|author|writer|literary/i, category: "Books", tags: ["books", "reading", "talk"], energy: 2, noise: 1, duration: 75 },
  { match: /lecture|talk|panel|discussion|conversation|speaker|symposium|forum/i, category: "Talk", tags: ["talk", "lecture", "ideas"], energy: 2, noise: 1, duration: 75 },
  { match: /food|tasting|taste of|cook|bake|barista|coffee|tea\b|dinner|brunch/i, category: "Food", tags: ["food", "social"], energy: 3, noise: 3, duration: 75 },
  { match: /social|community|cultural|festival|celebrat|party|mixer|craft|wreath|trivia|game night|games|holiday/i, category: "Social", tags: ["social", "community", "meet people"], energy: 3, noise: 3, duration: 90 },
  { match: /workshop|class|lesson|hands-on|fair/i, category: "Workshop", tags: ["workshop", "hands-on"], energy: 3, noise: 2, duration: 90 },
];

/** Event types that are academic or professional business, not free time. */
const BUSINESS_TYPES = /thesis|defen[cs]e|career|professional|networking|admission|webinar|academic calendar|info(rmation)? session|recruit|faculty|staff|training/i;
/** Titles of the same. */
const BUSINESS_TITLES = /\b(seminar|colloquium|defen[cs]e|dissertation|thesis|office hours|info(rmation)? sessions?|webinar|deadline|orientation|recruit\w*|career|employer|admissions?|masterclass|journal club|lab meeting|group meeting|committee|board meeting|town hall|registration|commencement|convocation|support group|study break for staff|mba|prospective (students?|families)|applicants?|admitted students)\b/i;
const CALLED_OFF = /\b(cancel{1,2}ed|postponed)\b/i;

/** "Public", "Free and open to the public!", "Everyone"; not "Not open to the public". */
const isPublicText = (text: string) => /\b(public|everyone|all welcome|open to all)\b/i.test(text) && !/\bnot\b/i.test(text);

function filterNames(event: LocalistEvent, include: RegExp, exclude?: RegExp): string[] {
  return Object.entries(event.filters ?? {})
    .filter(([key]) => include.test(key) && !(exclude && exclude.test(key)))
    .flatMap(([, values]) => (values ?? []).map((v) => v.name));
}

/** The calendar's own event types ("Performing Arts"), and its broader interest tags ("Arts/Music/Film"). */
const typeNames = (event: LocalistEvent) => filterNames(event, /type/, /interest/);
const interestNames = (event: LocalistEvent) => filterNames(event, /interest/);

/**
 * Whether anyone may come, not only the school's own people. A calendar that
 * says who an event is for must say the public; a custom "is this public"
 * field must say yes. With neither, only leisure kinds of event are kept.
 */
export function isOpenToPublic(event: LocalistEvent, profile: (typeof PROFILES)[number] | null): boolean {
  const audience = filterNames(event, /audience/);
  if (audience.length > 0) return audience.some(isPublicText);
  for (const [key, value] of Object.entries(event.custom_fields ?? {})) {
    if (typeof value !== "string") continue;
    if (/public/i.test(key)) return /^\s*yes/i.test(value);
    if (/open_to|audience/i.test(key)) return isPublicText(value);
  }
  return profile !== null && !["Talk", "Workshop"].includes(profile.category);
}

/** The event's own types decide first, then its title, then the calendar's broad interest tags. */
function profileFor(event: LocalistEvent): (typeof PROFILES)[number] | null {
  const types = typeNames(event).join(" | ");
  const interests = interestNames(event).join(" | ");
  return (
    (types ? PROFILES.find((p) => p.match.test(types)) : undefined) ??
    PROFILES.find((p) => p.match.test(event.title)) ??
    (interests ? PROFILES.find((p) => p.match.test(interests)) : undefined) ??
    null
  );
}

/** "$15", "$10-20", "Free" as a 0-4 price level; undefined when not given. */
export function priceLevel(free: boolean | null | undefined, cost: string | null | undefined): number | undefined {
  if (free) return 0;
  const amount = cost ? Number(/\d+(\.\d+)?/.exec(cost.replace(/,/g, ""))?.[0]) : NaN;
  if (cost && /free/i.test(cost) && !Number.isFinite(amount)) return 0;
  if (!Number.isFinite(amount)) return undefined;
  if (amount === 0) return 0;
  if (amount <= 15) return 1;
  if (amount <= 40) return 2;
  if (amount <= 100) return 3;
  return 4;
}

const num = (v: string | number | null | undefined) => {
  const n = typeof v === "number" ? v : v ? Number(v) : NaN;
  return Number.isFinite(n) && n !== 0 ? n : undefined;
};

const clean = (text: string | null | undefined, max: number) => {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

/** Noon local time on an all-day event's day, in ISO with the day's own offset. */
/** The hour of day, 0 to 23, in the community's time zone. */
function localHour(iso: string): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: COMMUNITY.timezone, hour: "numeric", hourCycle: "h23" }).format(new Date(iso)));
}

function noonOf(start: string): string {
  const day = start.slice(0, 10);
  const offset = /([+-]\d{2}:\d{2}|Z)$/.exec(start)?.[1] ?? "-05:00";
  return `${day}T12:00:00${offset}`;
}

/** One event instance as a catalog entry, or null when it is not for the public's free time. */
export function mapCampusEvent(event: LocalistEvent, instance: LocalistInstance, campus: Campus): ActivityInput | null {
  if (!event.title || !instance?.start) return null;
  if (event.private) return null;
  if ((event.experience ?? "inperson") === "virtual") return null;
  const types = [...typeNames(event), ...interestNames(event)].join(" | ");
  if (BUSINESS_TYPES.test(types) || BUSINESS_TITLES.test(event.title)) return null;

  const profile = profileFor(event);
  if (!isOpenToPublic(event, profile)) return null;
  // An away game ("Track & Field at Sharon") happens somewhere else.
  if (profile?.category === "Sports" && /\s(at|@)\s/i.test(event.title) && !/\bvs\.?\s/i.test(event.title)) return null;
  const kind = profile ?? { category: "Event", tags: ["event"], energy: 3, noise: 2, duration: 90 };

  const lat = num(event.geo?.latitude) ?? campus.lat;
  const lng = num(event.geo?.longitude) ?? campus.lng;
  const neighbourhood = nearestNeighbourhood(lat, lng);
  const venue = [event.location_name?.trim(), event.room_number?.trim()].filter(Boolean).join(", ");
  const street = event.address?.trim() || [event.geo?.street, event.geo?.city].filter(Boolean).join(", ");

  const allDay = Boolean(instance.all_day);
  // Between midnight and 6 AM the time is a placeholder or another time zone's
  // (MIT's athletics listings all start at 1:00 AM), not a time to show up.
  if (!allDay && localHour(instance.start) < 6) return null;
  const startsAt = allDay ? noonOf(instance.start) : instance.start;
  const minutes =
    !allDay && instance.end ? Math.round((Date.parse(instance.end) - Date.parse(instance.start)) / 60_000) : NaN;
  const durationMinutes = Number.isFinite(minutes) && minutes >= 20 && minutes <= 360 ? minutes : kind.duration;

  const status = (event.status ?? "live").toLowerCase();
  const calledOff = status !== "live" || CALLED_OFF.test(event.title);
  const description = clean(event.description_text, 420);

  return {
    source: "campus",
    externalId: `${campus.key}-${instance.id}`,
    title: clean(event.title, 140),
    description: description ? `At ${campus.name}. ${description}` : `At ${campus.name}.`,
    category: kind.category,
    tags: [...new Set([...kind.tags, campus.name.toLowerCase(), "campus event", ...(event.free ? ["free"] : [])])].slice(0, 8),
    venueName: venue || campus.name,
    address: street || campus.address,
    area: neighbourhood?.name,
    lat,
    lng,
    isPublicVenue: true,
    startsAt,
    endsAt: !allDay && instance.end ? instance.end : undefined,
    durationMinutes,
    energy: kind.energy,
    noise: kind.noise,
    groupFit: ["solo", "small_group", "open"],
    priceLevel: priceLevel(event.free, event.ticket_cost),
    url: event.localist_url ?? event.url ?? undefined,
    hoursNote: allDay ? "Runs all day; check the event page for its hours." : undefined,
    // A called-off event stays in the catalog, never offered.
    businessStatus: calledOff ? "closed_permanently" : "operational",
  };
}

async function fetchCampus(campus: Campus, now: Date): Promise<ActivityInput[]> {
  const items: ActivityInput[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const params = new URLSearchParams({
      start: localToday(now),
      days: String(DAYS_AHEAD),
      pp: String(PER_PAGE),
      page: String(page),
    });
    const res = await fetch(`https://${campus.host}/api/2/events?${params.toString()}`, {
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`${campus.name} calendar request failed (${res.status})`);
    const json = (await res.json()) as {
      events?: { event: LocalistEvent }[];
      page?: { current?: number; total?: number };
    };
    for (const { event } of json.events ?? []) {
      for (const { event_instance: instance } of event.event_instances ?? []) {
        const mapped = mapCampusEvent(event, instance, campus);
        if (mapped) items.push(mapped);
      }
    }
    if (!json.page?.total || page >= json.page.total) break;
  }
  return items;
}

export const campusSource: ActivitySource = {
  name: "campus",
  enabled: () => process.env.OFFHOURS_CAMPUS_EVENTS !== "off",
  async fetch() {
    const now = new Date();
    const results = await Promise.allSettled(CAMPUSES.map((c) => fetchCampus(c, now)));
    const failed = results.flatMap((r, i) => (r.status === "rejected" ? [CAMPUSES[i].name] : []));
    if (failed.length === CAMPUSES.length) throw new Error("No campus calendar answered");
    if (failed.length > 0) console.error(`campus calendars not reached this run: ${failed.join(", ")}`);
    const byId = new Map<string, ActivityInput>();
    for (const r of results) if (r.status === "fulfilled") for (const item of r.value) byId.set(item.externalId, item);
    return [...byId.values()];
  },
};
