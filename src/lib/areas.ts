import { haversineKm } from "@/lib/matcher/filters";

/**
 * Neighbourhoods and squares around the community, for sources that give a
 * point but no neighbourhood (OpenStreetMap, campus calendars). The area is
 * what people say ("Harvard Square", "Back Bay"); the city goes into the
 * address, so a search near "Cambridge" still finds a place in Harvard Square.
 * Centres are approximate.
 */

export interface Neighbourhood {
  name: string;
  city: string;
  lat: number;
  lng: number;
}

export const NEIGHBOURHOODS: Neighbourhood[] = [
  // Boston
  { name: "Back Bay", city: "Boston", lat: 42.3503, lng: -71.081 },
  { name: "Beacon Hill", city: "Boston", lat: 42.3588, lng: -71.0707 },
  { name: "Downtown", city: "Boston", lat: 42.3555, lng: -71.0605 },
  { name: "North End", city: "Boston", lat: 42.3647, lng: -71.0542 },
  { name: "West End", city: "Boston", lat: 42.364, lng: -71.066 },
  { name: "Chinatown", city: "Boston", lat: 42.35, lng: -71.0624 },
  { name: "South End", city: "Boston", lat: 42.342, lng: -71.073 },
  { name: "Fenway", city: "Boston", lat: 42.3429, lng: -71.0995 },
  { name: "Mission Hill", city: "Boston", lat: 42.333, lng: -71.103 },
  { name: "Seaport", city: "Boston", lat: 42.351, lng: -71.044 },
  { name: "South Boston", city: "Boston", lat: 42.3381, lng: -71.0476 },
  { name: "Charlestown", city: "Boston", lat: 42.3782, lng: -71.0602 },
  { name: "East Boston", city: "Boston", lat: 42.375, lng: -71.039 },
  { name: "Allston", city: "Boston", lat: 42.3539, lng: -71.1337 },
  { name: "Brighton", city: "Boston", lat: 42.3489, lng: -71.1556 },
  { name: "Jamaica Plain", city: "Boston", lat: 42.3097, lng: -71.1151 },
  { name: "Roxbury", city: "Boston", lat: 42.3152, lng: -71.0914 },
  { name: "Dorchester", city: "Boston", lat: 42.3016, lng: -71.0676 },
  { name: "Roslindale", city: "Boston", lat: 42.2832, lng: -71.127 },
  { name: "West Roxbury", city: "Boston", lat: 42.279, lng: -71.16 },
  { name: "Hyde Park", city: "Boston", lat: 42.255, lng: -71.124 },
  { name: "Mattapan", city: "Boston", lat: 42.277, lng: -71.092 },
  // Cambridge
  { name: "Kendall Square", city: "Cambridge", lat: 42.3629, lng: -71.0901 },
  { name: "Central Square", city: "Cambridge", lat: 42.3654, lng: -71.1037 },
  { name: "Harvard Square", city: "Cambridge", lat: 42.3736, lng: -71.119 },
  { name: "Inman Square", city: "Cambridge", lat: 42.374, lng: -71.101 },
  { name: "Porter Square", city: "Cambridge", lat: 42.3884, lng: -71.1191 },
  { name: "East Cambridge", city: "Cambridge", lat: 42.37, lng: -71.08 },
  { name: "Cambridgeport", city: "Cambridge", lat: 42.359, lng: -71.108 },
  { name: "North Cambridge", city: "Cambridge", lat: 42.395, lng: -71.133 },
  { name: "Fresh Pond", city: "Cambridge", lat: 42.383, lng: -71.143 },
  // Somerville
  { name: "Davis Square", city: "Somerville", lat: 42.3967, lng: -71.1223 },
  { name: "Union Square", city: "Somerville", lat: 42.3796, lng: -71.0937 },
  { name: "Assembly Square", city: "Somerville", lat: 42.3923, lng: -71.077 },
  { name: "Teele Square", city: "Somerville", lat: 42.4021, lng: -71.1287 },
  { name: "Ball Square", city: "Somerville", lat: 42.399, lng: -71.111 },
  // Brookline and the towns around
  { name: "Coolidge Corner", city: "Brookline", lat: 42.342, lng: -71.1213 },
  { name: "Brookline Village", city: "Brookline", lat: 42.3328, lng: -71.1167 },
  { name: "Chestnut Hill", city: "Newton", lat: 42.33, lng: -71.168 },
  { name: "Medford", city: "Medford", lat: 42.4184, lng: -71.1062 },
  { name: "Watertown", city: "Watertown", lat: 42.3709, lng: -71.1828 },
  { name: "Arlington", city: "Arlington", lat: 42.4154, lng: -71.1565 },
  { name: "Belmont", city: "Belmont", lat: 42.3959, lng: -71.1787 },
  { name: "Chelsea", city: "Chelsea", lat: 42.3918, lng: -71.0328 },
  { name: "Everett", city: "Everett", lat: 42.4084, lng: -71.0537 },
  { name: "Malden", city: "Malden", lat: 42.4251, lng: -71.0662 },
  { name: "Newton", city: "Newton", lat: 42.337, lng: -71.2092 },
];

/** Farther than this from every centre, a point gets no neighbourhood. */
const MAX_KM = 2.5;

/** The nearest neighbourhood to a point, or null when none is within maxKm. */
export function nearestNeighbourhood(lat: number, lng: number, maxKm = MAX_KM): Neighbourhood | null {
  let best: Neighbourhood | null = null;
  let bestKm = Infinity;
  for (const n of NEIGHBOURHOODS) {
    const km = haversineKm({ lat, lng }, n);
    if (km < bestKm) {
      best = n;
      bestKm = km;
    }
  }
  return bestKm <= maxKm ? best : null;
}

/**
 * Close enough to a neighbourhood's centre to name its city with confidence.
 * Near a city line (Porter Square sits on the Cambridge-Somerville border)
 * the nearest centre can be across it, so farther out no city is guessed.
 */
export const CONFIDENT_CITY_KM = 1.2;

const normalize = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * What a place name in a search can mean: itself, and when it is a city, each
 * of that city's neighbourhoods ("Cambridge" -> "Harvard Square", ...). A
 * place in Harvard Square is near Cambridge even when its address says less.
 */
export function placeAlternatives(near: string): string[] {
  const place = normalize(near);
  if (!place) return [];
  const within = NEIGHBOURHOODS.filter((n) => normalize(n.city) === place && normalize(n.name) !== place).map((n) =>
    normalize(n.name),
  );
  return [place, ...within];
}
