import { COMMUNITY } from "@/lib/config";
import type { ActivityInput, ActivitySource } from "@/lib/integrations/sources";
import { DAY_KEYS, type OpeningHours } from "@/lib/types";

/**
 * Undated places from the Google Places API (New), Text Search.
 *
 * NOT YET RUN AGAINST THE LIVE API. The request and field mask follow the
 * Places API (New) documentation; check one real response before relying on
 * it. Needs GOOGLE_PLACES_API_KEY.
 */

const ENDPOINT = "https://places.googleapis.com/v1/places:searchText";

const FIELD_MASK = [
  "places.id",
  "places.displayName",
  "places.formattedAddress",
  "places.location",
  "places.primaryType",
  "places.types",
  "places.editorialSummary",
  "places.googleMapsUri",
  "places.regularOpeningHours",
  "places.businessStatus",
].join(",");

/** What we search for, and the mood attributes each kind of place gets. */
const QUERIES: { query: string; category: string; energy: number; noise: number; duration: number }[] = [
  { query: "art museum", category: "Museum", energy: 2, noise: 1, duration: 120 },
  { query: "park with walking paths", category: "Outdoors", energy: 2, noise: 1, duration: 60 },
  { query: "quiet cafe", category: "Cafe", energy: 1, noise: 2, duration: 75 },
  { query: "independent bookstore", category: "Books", energy: 1, noise: 1, duration: 60 },
  { query: "food hall or night market", category: "Food", energy: 3, noise: 3, duration: 90 },
  { query: "bowling alley or arcade", category: "Games", energy: 4, noise: 4, duration: 120 },
];

interface Place {
  id: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  location?: { latitude?: number; longitude?: number };
  primaryType?: string;
  types?: string[];
  editorialSummary?: { text?: string };
  googleMapsUri?: string;
  regularOpeningHours?: { periods?: PlacePeriod[] };
  businessStatus?: "OPERATIONAL" | "CLOSED_TEMPORARILY" | "CLOSED_PERMANENTLY";
}

interface PlacePoint {
  /** 0 = Sunday. */
  day?: number;
  hour?: number;
  minute?: number;
}
interface PlacePeriod {
  open?: PlacePoint;
  close?: PlacePoint;
}

const hhmm = (p: PlacePoint) =>
  `${String(p.hour ?? 0).padStart(2, "0")}:${String(p.minute ?? 0).padStart(2, "0")}`;

/**
 * Google's weekly periods in our format. A period with no close means open
 * around the clock; one that runs past midnight keeps its close time, which
 * our format reads as "the next day".
 */
export function mapOpeningHours(periods: PlacePeriod[] | undefined): OpeningHours | undefined {
  if (!periods || periods.length === 0) return undefined;
  if (periods.some((p) => p.open && !p.close)) return {};
  const weekly: NonNullable<OpeningHours["weekly"]> = {};
  for (const { open, close } of periods) {
    if (!open || !close || open.day === undefined) continue;
    const key = DAY_KEYS[open.day];
    if (!key) continue;
    // More than a day in one go is rare; cap it at midnight after the open.
    const spansDays = ((close.day ?? open.day) - open.day + 7) % 7;
    const closes = spansDays > 1 ? "24:00" : hhmm(close);
    (weekly[key] ??= []).push([hhmm(open), closes]);
  }
  return { weekly };
}

const STATUS = {
  OPERATIONAL: "operational",
  CLOSED_TEMPORARILY: "closed_temporarily",
  CLOSED_PERMANENTLY: "closed_permanently",
} as const;

export function mapPlace(
  place: Place,
  kind: (typeof QUERIES)[number],
  now: Date = new Date(),
): ActivityInput | null {
  const title = place.displayName?.text;
  if (!title) return null;
  const openingHours = mapOpeningHours(place.regularOpeningHours?.periods);
  return {
    source: "places",
    externalId: place.id,
    title,
    description: place.editorialSummary?.text,
    category: kind.category,
    tags: (place.types ?? []).slice(0, 6).map((t) => t.replace(/_/g, " ")),
    venueName: title,
    address: place.formattedAddress,
    lat: place.location?.latitude,
    lng: place.location?.longitude,
    isPublicVenue: true,
    durationMinutes: kind.duration,
    energy: kind.energy,
    noise: kind.noise,
    groupFit: ["solo", "small_group", "open"],
    url: place.googleMapsUri,
    openingHours,
    // Live from Google at ingest time, so "checked" is now.
    hoursCheckedAt: openingHours ? now.toISOString() : undefined,
    businessStatus: place.businessStatus ? STATUS[place.businessStatus] : undefined,
  };
}

export const placesSource: ActivitySource = {
  name: "places",
  enabled: () => Boolean(process.env.GOOGLE_PLACES_API_KEY),
  async fetch() {
    const results = new Map<string, ActivityInput>();
    for (const kind of QUERIES) {
      const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": process.env.GOOGLE_PLACES_API_KEY ?? "",
          "X-Goog-FieldMask": FIELD_MASK,
        },
        body: JSON.stringify({
          textQuery: kind.query,
          locationBias: {
            circle: {
              center: { latitude: COMMUNITY.center.lat, longitude: COMMUNITY.center.lng },
              radius: COMMUNITY.radiusKm * 1000,
            },
          },
        }),
      });
      if (!res.ok) throw new Error(`Places request failed (${res.status}) for "${kind.query}"`);
      const json = (await res.json()) as { places?: Place[] };
      for (const place of json.places ?? []) {
        const mapped = mapPlace(place, kind);
        if (mapped && !results.has(mapped.externalId)) results.set(mapped.externalId, mapped);
      }
    }
    return [...results.values()];
  },
};
