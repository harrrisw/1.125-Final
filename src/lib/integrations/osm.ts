import { COMMUNITY } from "@/lib/config";
import { CONFIDENT_CITY_KM, nearestNeighbourhood } from "@/lib/areas";
import { parseOsmOpeningHours } from "@/lib/integrations/osm-hours";
import type { ActivityInput, ActivitySource } from "@/lib/integrations/sources";
import { USER_AGENT } from "@/lib/web/agent";

/**
 * Places from OpenStreetMap through the Overpass API: museums, galleries,
 * cinemas, bookshops, cafés, parks, climbing gyms and the like across the
 * community's area. No key is needed. One query per run, sent to the first
 * public Overpass server that answers (OVERPASS_URL first when set).
 *
 * OpenStreetMap data is © OpenStreetMap contributors, under the Open Database
 * License; every card and Explore row that shows one of these places credits
 * it (src/components/source-credit.tsx), as does the map.
 *
 * Only places that look maintained are kept: a café needs its hours and a
 * website, a park a Wikidata entry, and so on (see KINDS). Indoor places
 * whose visit depends on the time of day need their hours, so nothing is
 * offered at an hour it is shut; parks without hours are daylight-only.
 */

/** Public instances that permit app use, listed on wiki.openstreetmap.org/wiki/Overpass_API. */
const SERVERS = [
  "https://maps.vk.com/osm/tools/overpass/api/interpreter",
  // kumi.systems is the former name of Private.coffee, not an independent fallback.
  "https://overpass.private.coffee/api/interpreter",
];
/** The whole step stays within this, so the daily job has time left for the other sources. */
const OVERPASS_BUDGET_MS = 180_000;
const QUERY_TIMEOUT_SECONDS = 45;
/** Leave time for the configured server and both independent public fallbacks. */
const PER_SERVER_MS = (QUERY_TIMEOUT_SECONDS + 10) * 1_000;

/** How much a place has to show before it is kept. */
type Keep =
  | "named" // any named place
  | "notable" // a website or a Wikidata entry
  | "wikidata" // a Wikidata entry
  | "hours" // its opening hours
  | "hours_and_website"; // both

interface Kind {
  key: string;
  /** Overpass tag filters; an element matching any of them is this kind. */
  filters: string[];
  category: string;
  tags: string[];
  energy: number;
  noise: number;
  duration: number;
  keep: Keep;
  /** Without known hours it is left out (indoors, with set hours). */
  needsHours?: boolean;
  /** Without known hours it is offered in daylight only (parks). */
  daylight?: boolean;
  /** Shown with the place when its hours are not known. */
  hoursNote?: string;
}

export const KINDS: Kind[] = [
  { key: "museum", filters: ['["tourism"="museum"]'], category: "Museum", tags: ["museum", "history", "indoor", "exhibits"], energy: 2, noise: 1, duration: 90, keep: "named", needsHours: true },
  { key: "gallery", filters: ['["tourism"="gallery"]'], category: "Art", tags: ["art", "gallery", "galleries", "indoor"], energy: 1, noise: 1, duration: 45, keep: "named", needsHours: true },
  { key: "arts_centre", filters: ['["amenity"="arts_centre"]'], category: "Art", tags: ["art", "arts centre", "performance", "indoor"], energy: 2, noise: 2, duration: 75, keep: "named", hoursNote: "Programme varies; check what is on." },
  { key: "cinema", filters: ['["amenity"="cinema"]'], category: "Film", tags: ["film", "cinema", "movies", "indoor"], energy: 1, noise: 2, duration: 130, keep: "named", hoursNote: "Screening times vary; check the listings." },
  { key: "theatre", filters: ['["amenity"="theatre"]'], category: "Performance", tags: ["theatre", "performance", "shows", "indoor"], energy: 2, noise: 2, duration: 140, keep: "notable", hoursNote: "Show times vary; check what is on." },
  { key: "library", filters: ['["amenity"="library"]'], category: "Library", tags: ["library", "books", "reading", "quiet", "indoor"], energy: 1, noise: 1, duration: 75, keep: "notable", needsHours: true },
  { key: "books", filters: ['["shop"="books"]'], category: "Books", tags: ["books", "bookstore", "browse", "indoor"], energy: 1, noise: 1, duration: 45, keep: "named", needsHours: true },
  { key: "records", filters: ['["shop"="music"]'], category: "Music", tags: ["records", "vinyl", "music", "browse", "indoor"], energy: 1, noise: 2, duration: 40, keep: "notable", needsHours: true },
  { key: "games_shop", filters: ['["shop"~"^(games|video_games)$"]'], category: "Games", tags: ["games", "board games", "browse", "indoor"], energy: 2, noise: 2, duration: 45, keep: "named", needsHours: true },
  { key: "cafe", filters: ['["amenity"="cafe"]'], category: "Cafe", tags: ["cafe", "coffee", "tea", "indoor"], energy: 1, noise: 2, duration: 60, keep: "hours_and_website", needsHours: true },
  { key: "ice_cream", filters: ['["amenity"="ice_cream"]'], category: "Food", tags: ["ice cream", "dessert", "treat"], energy: 2, noise: 2, duration: 30, keep: "hours", needsHours: true },
  { key: "food_hall", filters: ['["amenity"~"^(food_court|marketplace)$"]'], category: "Food", tags: ["food", "market", "food hall"], energy: 3, noise: 3, duration: 75, keep: "notable", hoursNote: "Hours not listed; check before going." },
  { key: "park", filters: ['["leisure"="park"]'], category: "Outdoors", tags: ["park", "outdoors", "walk", "nature"], energy: 2, noise: 1, duration: 60, keep: "wikidata", daylight: true },
  { key: "garden", filters: ['["leisure"~"^(garden|nature_reserve)$"]'], category: "Outdoors", tags: ["garden", "nature", "outdoors", "walk"], energy: 2, noise: 1, duration: 60, keep: "notable", daylight: true },
  { key: "viewpoint", filters: ['["tourism"="viewpoint"]'], category: "Outdoors", tags: ["view", "outdoors", "walk"], energy: 2, noise: 1, duration: 30, keep: "named" },
  { key: "attraction", filters: ['["tourism"~"^(attraction|aquarium|zoo)$"]'], category: "Sights", tags: ["sights", "landmark", "history"], energy: 2, noise: 2, duration: 60, keep: "wikidata", hoursNote: "Hours not listed; check before going." },
  { key: "play", filters: ['["leisure"~"^(bowling_alley|amusement_arcade|escape_game|miniature_golf)$"]'], category: "Games", tags: ["games", "indoor"], energy: 4, noise: 4, duration: 90, keep: "named", hoursNote: "Hours not listed; check before going." },
  { key: "ice_rink", filters: ['["leisure"="ice_rink"]'], category: "Active", tags: ["skating", "ice skating", "active"], energy: 4, noise: 3, duration: 75, keep: "notable", hoursNote: "Public skating times vary; check before going." },
  { key: "climbing", filters: ['["leisure"="sports_centre"]["sport"~"climbing|bouldering"]'], category: "Active", tags: ["climbing", "bouldering", "active", "indoor"], energy: 5, noise: 3, duration: 90, keep: "named", hoursNote: "Hours not listed; check before going." },
];

/** Extra words for a place from its exact OpenStreetMap tag, so searches for them find it. */
const VALUE_TAGS: Record<string, string[]> = {
  bowling_alley: ["bowling"],
  amusement_arcade: ["arcade", "video games"],
  escape_game: ["escape room", "puzzle"],
  miniature_golf: ["mini golf"],
  nature_reserve: ["nature reserve", "trail", "hike"],
  garden: ["garden", "flowers"],
  aquarium: ["aquarium", "animals"],
  zoo: ["zoo", "animals"],
  marketplace: ["market"],
  food_court: ["food court"],
  video_games: ["video games"],
};

export interface OsmElement {
  type: "node" | "way" | "relation";
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

/**
 * The Overpass query for every kind, in the box around the community's
 * circle. A box is far cheaper for the server than a radius search; the
 * corners are cut off afterwards.
 */
export function buildQuery(radiusKm = COMMUNITY.radiusKm): string {
  const { lat, lng } = COMMUNITY.center;
  const dLat = radiusKm / 111;
  const dLng = radiusKm / (111 * Math.cos((lat * Math.PI) / 180));
  const box = [lat - dLat, lng - dLng, lat + dLat, lng + dLng].map((v) => v.toFixed(4)).join(",");
  const lines = KINDS.flatMap((k) => k.filters.map((f) => `  nwr${f}["name"];`));
  return `[out:json][timeout:${QUERY_TIMEOUT_SECONDS}][bbox:${box}];\n(\n${lines.join("\n")}\n);\nout tags center;`;
}

/** Inside the community's circle (the query asks for the box around it). */
function inCircle(lat: number, lng: number): boolean {
  return closeBy({ lat, lng }, { lat: COMMUNITY.center.lat, lng: COMMUNITY.center.lng }, COMMUNITY.radiusKm);
}

/** Which kind an element is, by its tags. */
export function kindOf(tags: Record<string, string>): Kind | null {
  return KINDS.find((kind) => kind.filters.some((f) => matchesFilter(tags, f))) ?? null;
}

/** Evaluates one Overpass filter such as ["amenity"="cafe"] or ["shop"~"^(games|video_games)$"] against tags. */
function matchesFilter(tags: Record<string, string>, filter: string): boolean {
  for (const [, key, op, value] of filter.matchAll(/\["([^"]+)"(=|~)"([^"]*)"\]/g)) {
    const actual = tags[key];
    if (actual === undefined) return false;
    if (op === "=" ? actual !== value : !new RegExp(value).test(actual)) return false;
  }
  return true;
}

const websiteOf = (tags: Record<string, string>): string | undefined => {
  const raw = (tags.website ?? tags["contact:website"] ?? tags.url ?? "").split(";")[0].trim();
  if (!raw) return undefined;
  const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    return new URL(url).toString();
  } catch {
    return undefined;
  }
};

function keeps(kind: Kind, tags: Record<string, string>): boolean {
  const website = Boolean(websiteOf(tags));
  const wikidata = Boolean(tags.wikidata);
  switch (kind.keep) {
    case "named":
      return true;
    case "notable":
      return website || wikidata;
    case "wikidata":
      return wikidata;
    case "hours":
      return Boolean(tags.opening_hours);
    case "hours_and_website":
      return Boolean(tags.opening_hours) && website;
  }
}

const PRIVATE_ACCESS = new Set(["private", "no", "customers", "permit", "members"]);
/** Places for small children, which students rarely want suggested. */
const FOR_CHILDREN = /\b(kids?|children'?s|toddlers?|chuck e\.? cheese)\b/i;
/** "Parks" that are really playgrounds or ball fields. */
const NOT_A_PARK = /\b(playground|tot lot|field|fields|courts?|schoolyard|school yard)\b/i;

/** Leaves out what a student from any school would not want or could not use. */
function suitable(kind: Kind, tags: Record<string, string>, name: string): boolean {
  if (PRIVATE_ACCESS.has(tags.access ?? "")) return false;
  if (/\b(closed|disused|demolished)\b/i.test(name) || FOR_CHILDREN.test(name)) return false;
  // Chain cafés are everywhere already; the catalog keeps the ones with character.
  if ((kind.key === "cafe" || kind.key === "ice_cream") && (tags.brand || tags["brand:wikidata"])) return false;
  if (kind.key === "park" && NOT_A_PARK.test(name)) return false;
  // University libraries admit their own students only; public libraries admit everyone.
  if (kind.key === "library") {
    return /public library/i.test(`${tags.operator ?? ""} ${name}`) || /\bbranch\b/i.test(name);
  }
  return true;
}

/** One OpenStreetMap element as a catalog entry, or null when it is not worth offering. */
/** A check date a mapper recorded for the hours (or the whole place) within the past year. */
function recentCheck(tags: Record<string, string>, now: Date): string | undefined {
  const value = (tags["check_date:opening_hours"] ?? tags.check_date)?.trim();
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const age = now.getTime() - Date.parse(`${value}T12:00:00Z`);
  return age >= -86_400_000 && age <= 365 * 86_400_000 ? value : undefined;
}

export function mapElement(element: OsmElement, now: Date = new Date()): ActivityInput | null {
  const tags = element.tags ?? {};
  const name = tags.name?.trim();
  if (!name) return null;
  const kind = kindOf(tags);
  if (!kind || !keeps(kind, tags) || !suitable(kind, tags, name)) return null;

  const lat = element.lat ?? element.center?.lat;
  const lng = element.lon ?? element.center?.lon;
  if (lat === undefined || lng === undefined || !inCircle(lat, lng)) return null;

  const openingHours = parseOsmOpeningHours(tags.opening_hours);
  if (!openingHours && kind.needsHours) return null;

  const neighbourhood = nearestNeighbourhood(lat, lng);
  const taggedCity = tags["addr:city"]?.trim();
  const street = [tags["addr:housenumber"], tags["addr:street"]].filter(Boolean).join(" ").trim();
  // A guessed city only helps a map search find the street; it is never the whole address.
  const city = taggedCity || (street ? nearestNeighbourhood(lat, lng, CONFIDENT_CITY_KM)?.city : undefined);
  const address = [street || null, city ?? null].filter(Boolean).join(", ") || undefined;

  const value = tags.tourism ?? tags.amenity ?? tags.shop ?? tags.leisure ?? "";
  const cuisine = (tags.cuisine ?? "")
    .split(";")
    .map((c) => c.trim().replace(/_/g, " "))
    .filter((c) => c && c !== "coffee shop");
  const extraTags = [...(VALUE_TAGS[value] ?? []), ...cuisine.slice(0, 2)];
  if (tags.sport) extraTags.push(...tags.sport.split(";").slice(0, 2).map((s) => s.replace(/_/g, " ")));

  const hoursNote = openingHours ? undefined : kind.daylight ? "Best in daylight." : kind.hoursNote;
  return {
    source: "osm",
    externalId: `${element.type}/${element.id}`,
    title: name,
    description: tags.description?.slice(0, 300),
    category: kind.category,
    tags: [...new Set([...kind.tags, ...extraTags])].slice(0, 8),
    venueName: name,
    address,
    area: neighbourhood?.name ?? taggedCity,
    lat,
    lng,
    isPublicVenue: true,
    durationMinutes: kind.duration,
    energy: kind.energy,
    noise: kind.noise,
    groupFit: ["solo", "small_group", "open"],
    url: websiteOf(tags),
    openingHours: openingHours ?? (kind.daylight ? { daylight: true } : undefined),
    // Checked by OpenStreetMap's mappers, not by us: their check date when it is recent, else none,
    // so the card says to confirm before going.
    hoursCheckedAt: openingHours ? recentCheck(tags, now) : undefined,
    hoursNote,
  };
}

/**
 * The same place is sometimes mapped twice (a point and a building). Keeps
 * the entry with more detail when two share a name within 150 metres.
 */
export function dedupePlaces(items: ActivityInput[]): ActivityInput[] {
  const kept: ActivityInput[] = [];
  const detail = (a: ActivityInput) => (a.url ? 2 : 0) + (a.openingHours?.weekly ? 2 : 0) + (a.address ? 1 : 0);
  for (const item of items) {
    const twin = kept.findIndex((k) => sameName(k.title, item.title) && closeBy(k, item, 0.15));
    if (twin === -1) kept.push(item);
    else if (detail(item) > detail(kept[twin])) kept[twin] = item;
  }
  return kept;
}

const simplify = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/^the\s+/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

export function sameName(a: string, b: string): boolean {
  const x = simplify(a);
  const y = simplify(b);
  return x === y || (x.length >= 6 && y.length >= 6 && (x.startsWith(y) || y.startsWith(x)));
}

export function closeBy(a: Pick<ActivityInput, "lat" | "lng">, b: Pick<ActivityInput, "lat" | "lng">, km: number): boolean {
  if (a.lat === undefined || a.lng === undefined || b.lat === undefined || b.lng === undefined) return false;
  const dLat = (a.lat - b.lat) * 111;
  const dLng = (a.lng - b.lng) * 111 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dLat, dLng) <= km;
}

async function runQuery(query: string, budgetMs = OVERPASS_BUDGET_MS): Promise<OsmElement[]> {
  const servers = [process.env.OVERPASS_URL?.trim(), ...SERVERS].filter((s): s is string => Boolean(s));
  const deadline = Date.now() + budgetMs;
  const failures: string[] = [];
  for (const server of [...new Set(servers)]) {
    const left = deadline - Date.now();
    if (left < 5_000) {
      failures.push("out of time");
      break;
    }
    let host = "configured endpoint";
    try {
      const url = new URL(server);
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Expected an HTTP(S) Overpass URL");
      host = url.host;
      const res = await fetch(server, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
        body: new URLSearchParams({ data: query }).toString(),
        signal: AbortSignal.timeout(Math.min(PER_SERVER_MS, left)),
      });
      if (!res.ok) {
        failures.push(`${host}: ${res.status}`);
        continue;
      }
      const json = (await res.json()) as { elements?: OsmElement[]; remark?: string } | null;
      // Overpass can return HTTP 200 with an error and an empty or partial
      // elements array. Do not treat that as a completed catalog refresh.
      if (json?.remark) throw new Error(json.remark);
      if (!Array.isArray(json?.elements)) throw new Error("Invalid Overpass response: missing elements array");
      return json.elements;
    } catch (err) {
      failures.push(`${host}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`No Overpass server answered (${failures.join("; ")})`);
}

export const osmSource: ActivitySource = {
  name: "osm",
  enabled: () => process.env.OFFHOURS_OSM !== "off",
  retireMissing: true,
  async fetch() {
    const now = new Date();
    const elements = await runQuery(buildQuery());
    const mapped = elements
      .map((e) => mapElement(e, now))
      .filter((a): a is ActivityInput => a !== null);
    return dedupePlaces(mapped);
  },
};
