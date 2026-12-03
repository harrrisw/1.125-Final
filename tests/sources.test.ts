import { afterEach, describe, expect, it, vi } from "vitest";
import { nearestNeighbourhood, placeAlternatives } from "@/lib/areas";
import { campusSource, isOpenToPublic, mapCampusEvent, priceLevel, type Campus, type LocalistEvent } from "@/lib/integrations/campus";
import { withoutKnownPlaces } from "@/lib/integrations/catalog";
import { buildQuery, dedupePlaces, KINDS, mapElement, osmSource, type OsmElement } from "@/lib/integrations/osm";
import { parseOsmOpeningHours } from "@/lib/integrations/osm-hours";
import type { ActivityInput } from "@/lib/integrations/sources";

describe("OpenStreetMap opening hours", () => {
  it("reads day ranges, lists and plain times", () => {
    expect(parseOsmOpeningHours("Mo-Fr 08:00-18:00; Sa,Su 09:00-17:00")).toEqual({
      weekly: {
        mon: [["08:00", "18:00"]], tue: [["08:00", "18:00"]], wed: [["08:00", "18:00"]], thu: [["08:00", "18:00"]],
        fri: [["08:00", "18:00"]], sat: [["09:00", "17:00"]], sun: [["09:00", "17:00"]],
      },
    });
    expect(parseOsmOpeningHours("11:00-23:00")?.weekly?.wed).toEqual([["11:00", "23:00"]]);
    expect(parseOsmOpeningHours("Mo, We, Sa 9:00-17:00")?.weekly).toEqual({
      mon: [["09:00", "17:00"]], wed: [["09:00", "17:00"]], sat: [["09:00", "17:00"]],
    });
  });

  it("splits rules on a comma only between a time and a day", () => {
    const hours = parseOsmOpeningHours("Mo-Th 12:00-22:00, Fr-Sa 12:00-01:00")?.weekly;
    expect(hours?.thu).toEqual([["12:00", "22:00"]]);
    expect(hours?.sat).toEqual([["12:00", "01:00"]]);
    expect(hours?.sun).toBeUndefined();
    expect(parseOsmOpeningHours("Mo-Fr 08:00-12:00,13:00-17:00")?.weekly?.mon).toEqual([
      ["08:00", "12:00"],
      ["13:00", "17:00"],
    ]);
  });

  it("lets a later rule replace an earlier one, and wraps day ranges", () => {
    const hours = parseOsmOpeningHours("Mo-Su 10:00-18:00; Mo off; Fr-Su 10:00-21:00")?.weekly;
    expect(hours?.mon).toBeUndefined();
    expect(hours?.tue).toEqual([["10:00", "18:00"]]);
    expect(hours?.sun).toEqual([["10:00", "21:00"]]);
    expect(Object.keys(parseOsmOpeningHours("Fr-Mo 10:00-16:00")?.weekly ?? {}).sort()).toEqual(["fri", "mon", "sat", "sun"]);
  });

  it("writes midnight as 24:00 and treats 24/7 as any hour", () => {
    expect(parseOsmOpeningHours("Mo-Su 08:00-00:00")?.weekly?.tue).toEqual([["08:00", "24:00"]]);
    expect(parseOsmOpeningHours("24/7")).toEqual({});
  });

  it("leaves out holiday rules but keeps the regular week", () => {
    expect(parseOsmOpeningHours("Tu-Su 10:00-17:00; PH off")?.weekly?.tue).toEqual([["10:00", "17:00"]]);
    expect(parseOsmOpeningHours("PH,Mo-Su 05:30-15:30")?.weekly?.mon).toEqual([["05:30", "15:30"]]);
    const withDates = parseOsmOpeningHours("Mo-Fr 07:00-15:00; Sa-Su 08:00-16:00; Nov Th[4] off; Dec 25 off");
    expect(withDates?.weekly?.sat).toEqual([["08:00", "16:00"]]);
    expect(parseOsmOpeningHours("Jan-Dec Tu,Th 09:00-17:00")?.weekly?.tue).toEqual([["09:00", "17:00"]]);
  });

  it("gives up rather than guess on what it does not understand", () => {
    for (const value of ["by appointment", "sunrise-sunset", "Sep-Jun Sa 09:00-17:00", "Mo-Fr 18:00+", "Mo-Fr 09:00-17:00 \"call first\"", "", "Mo-Su off"]) {
      expect(parseOsmOpeningHours(value), value).toBeUndefined();
    }
  });
});

const element = (tags: Record<string, string>, at = { lat: 42.3736, lon: -71.119 }): OsmElement => ({
  type: "node",
  id: Math.floor(Math.random() * 1e9),
  ...at,
  tags,
});

describe("OpenStreetMap places", () => {
  it("asks for every kind, inside a box around the community", () => {
    const query = buildQuery();
    const [south, west, north, east] = /\[bbox:([-\d.]+),([-\d.]+),([-\d.]+),([-\d.]+)\]/.exec(query)!.slice(1).map(Number);
    // The community's centre (42.3601, -71.0942) with 12 km on every side, give or take.
    expect(south).toBeCloseTo(42.252, 2);
    expect(north).toBeCloseTo(42.468, 2);
    expect(west).toBeCloseTo(-71.24, 2);
    expect(east).toBeCloseTo(-70.948, 2);
    for (const kind of KINDS) for (const filter of kind.filters) expect(query).toContain(filter);
  });

  it("keeps a café only with hours and a website, and never a chain", () => {
    const hours = "Mo-Su 07:00-19:00";
    expect(mapElement(element({ amenity: "cafe", name: "Tatte" }))).toBeNull();
    expect(mapElement(element({ amenity: "cafe", name: "Tatte", opening_hours: hours }))).toBeNull();
    expect(mapElement(element({ amenity: "cafe", name: "Starbucks", opening_hours: hours, website: "https://starbucks.com", brand: "Starbucks" }))).toBeNull();
    const cafe = mapElement(element({ amenity: "cafe", name: "Café Pamplona", opening_hours: hours, website: "cafepamplona.com", "addr:housenumber": "12", "addr:street": "Bow Street", "addr:city": "Cambridge", cuisine: "coffee_shop;spanish" }));
    expect(cafe).toMatchObject({
      source: "osm",
      category: "Cafe",
      area: "Harvard Square",
      address: "12 Bow Street, Cambridge",
      url: "https://cafepamplona.com/",
      openingHours: { weekly: { mon: [["07:00", "19:00"]] } },
    });
    expect(cafe?.tags).toContain("spanish");
    // Hours in OpenStreetMap count as checked only on a mapper's recent check date.
    expect(cafe?.hoursCheckedAt).toBeUndefined();
    const now = new Date("2026-12-02T12:00:00Z");
    const dated = (date: string) => mapElement(element({ amenity: "cafe", name: "Dated Cafe", opening_hours: hours, website: "dated.example.com", "check_date:opening_hours": date }), now);
    expect(dated("2026-09-14")?.hoursCheckedAt).toBe("2026-09-14");
    expect(dated("2023-05-01")?.hoursCheckedAt).toBeUndefined();
    expect(dated("soon")?.hoursCheckedAt).toBeUndefined();
  });

  it("offers a park without hours in daylight only, but not a playground or ball field", () => {
    const park = mapElement(element({ leisure: "park", name: "Boston Common", wikidata: "Q49128" }, { lat: 42.355, lon: -71.0656 }));
    expect(park).toMatchObject({ category: "Outdoors", openingHours: { daylight: true }, hoursNote: "Best in daylight." });
    expect(mapElement(element({ leisure: "park", name: "Burns Playground", wikidata: "Q1" }))).toBeNull();
    expect(mapElement(element({ leisure: "park", name: "Hynes Field", wikidata: "Q2" }))).toBeNull();
    expect(mapElement(element({ leisure: "park", name: "Tiny Park" }))).toBeNull();
  });

  it("keeps public libraries, not university ones, and leaves out places for small children", () => {
    const hours = { opening_hours: "Mo-Sa 09:00-17:00", website: "https://example.org" };
    expect(mapElement(element({ amenity: "library", name: "Central Square Branch", operator: "Cambridge Public Library", ...hours }))).not.toBeNull();
    expect(mapElement(element({ amenity: "library", name: "Frances Loeb Library", operator: "Harvard University", ...hours }))).toBeNull();
    expect(mapElement(element({ tourism: "museum", name: "Boston Children's Museum", ...hours }))).toBeNull();
    expect(mapElement(element({ leisure: "amusement_arcade", name: "Chuck E. Cheese" }))).toBeNull();
  });

  it("needs hours for an indoor place with set hours, and notes when a show-based one has none", () => {
    expect(mapElement(element({ tourism: "museum", name: "MIT Museum" }))).toBeNull();
    expect(mapElement(element({ amenity: "cinema", name: "Brattle Theatre" }))).toMatchObject({
      category: "Film",
      hoursNote: "Screening times vary; check the listings.",
      openingHours: undefined,
    });
  });

  it("tags a place with its exact kind, so searches for it find it", () => {
    const rock = mapElement(element({ leisure: "sports_centre", sport: "climbing", name: "Boston Bouldering Project" }));
    expect(rock?.category).toBe("Active");
    expect(rock?.tags).toEqual(expect.arrayContaining(["climbing", "bouldering"]));
    expect(mapElement(element({ leisure: "bowling_alley", name: "Sacco's Bowl Haven" }))?.tags).toContain("bowling");
  });

  it("guesses a city for the address only close to a neighbourhood's centre, and never alone", () => {
    const museum = { tourism: "museum", opening_hours: "Tu-Su 10:00-16:00", "addr:street": "Westwood Road", "addr:housenumber": "1" };
    // Right at Davis Square: Somerville.
    expect(mapElement(element({ ...museum, name: "Davis Museum" }, { lat: 42.3965, lon: -71.122 }))?.address).toBe("1 Westwood Road, Somerville");
    // 1.6 km from Fresh Pond and farther from the rest: the area, but no city.
    const between = mapElement(element({ ...museum, name: "Between Museum" }, { lat: 42.372, lon: -71.155 }));
    expect(between).toMatchObject({ address: "1 Westwood Road", area: "Fresh Pond" });
    // A city on its own is not an address.
    const noStreet = mapElement(element({ tourism: "museum", name: "Square Museum", opening_hours: "Tu-Su 10:00-16:00" }));
    expect(noStreet?.address).toBeUndefined();
    expect(noStreet?.area).toBe("Harvard Square");
  });

  it("drops places outside the community's circle", () => {
    expect(mapElement(element({ amenity: "cinema", name: "Far Away Cinema" }, { lat: 42.6, lon: -71.4 }))).toBeNull();
  });

  it("keeps one entry when a place is mapped twice, the one with more detail", () => {
    const a = mapElement(element({ amenity: "cinema", name: "Coolidge Corner Theatre" }, { lat: 42.3423, lon: -71.1212 }))!;
    const b = mapElement(element({ amenity: "cinema", name: "The Coolidge Corner Theatre", website: "https://coolidge.org" }, { lat: 42.3424, lon: -71.1213 }))!;
    const kept = dedupePlaces([a, b]);
    expect(kept).toHaveLength(1);
    expect(kept[0].url).toBe("https://coolidge.org/");
  });
});

describe("catalog sources together", () => {
  it("does not add a place an earlier source already has, but keeps events", () => {
    const seed = { source: "seed", externalId: "brattle", title: "Brattle Theatre", lat: 42.3735, lng: -71.1204, tags: [], groupFit: [], isPublicVenue: true } as ActivityInput;
    const again = { ...seed, source: "osm", externalId: "node/1", title: "The Brattle Theatre", lat: 42.3736, lng: -71.1203 } as ActivityInput;
    const elsewhere = { ...again, externalId: "node/2", lat: 42.39, lng: -71.1 } as ActivityInput;
    const screening = { ...again, externalId: "campus-1", source: "campus", startsAt: "2026-12-05T19:00:00-05:00" } as ActivityInput;
    expect(withoutKnownPlaces([again, elsewhere, screening], [seed]).map((a) => a.externalId)).toEqual(["node/2", "campus-1"]);
  });
});

describe("neighbourhoods", () => {
  it("finds the nearest one, and none far from all of them", () => {
    expect(nearestNeighbourhood(42.3736, -71.119)?.name).toBe("Harvard Square");
    expect(nearestNeighbourhood(42.3503, -71.081)?.city).toBe("Boston");
    expect(nearestNeighbourhood(42.6, -71.4)).toBeNull();
  });

  it("reads a city in a search as the city and its neighbourhoods", () => {
    const cambridge = placeAlternatives("Cambridge");
    expect(cambridge[0]).toBe("cambridge");
    expect(cambridge).toEqual(expect.arrayContaining(["harvard square", "kendall square", "central square"]));
    expect(placeAlternatives("Back Bay")).toEqual(["back bay"]);
    expect(placeAlternatives("  ")).toEqual([]);
  });
});

const MIT: Campus = { key: "mit", name: "MIT", host: "calendar.mit.edu", address: "77 Massachusetts Ave, Cambridge", lat: 42.3592, lng: -71.0935 };
const instance = { id: 77, start: "2026-12-05T19:30:00-05:00", end: "2026-12-05T21:00:00-05:00", all_day: false };
const event = (over: Partial<LocalistEvent> = {}): LocalistEvent => ({
  id: 1,
  title: "Concerts in the Chapel",
  localist_url: "https://calendar.mit.edu/event/concerts-in-the-chapel",
  description_text: "An hour of chamber music.",
  location_name: "MIT Chapel",
  experience: "inperson",
  status: "live",
  free: true,
  filters: {
    event_types: [{ name: "Performing Arts" }],
    event_events_by_interest: [{ name: "Arts/Music/Film" }],
    event_audience: [{ name: "Public" }, { name: "Students" }],
  },
  geo: { latitude: "42.358", longitude: "-71.0946" },
  ...over,
});

describe("campus calendar events", () => {
  it("maps a public concert, using the event's own type before the calendar's broad interest tags", () => {
    expect(mapCampusEvent(event(), instance, MIT)).toMatchObject({
      source: "campus",
      externalId: "mit-77",
      title: "Concerts in the Chapel",
      category: "Performance",
      venueName: "MIT Chapel",
      startsAt: "2026-12-05T19:30:00-05:00",
      durationMinutes: 90,
      priceLevel: 0,
      url: "https://calendar.mit.edu/event/concerts-in-the-chapel",
      area: "Kendall Square",
      businessStatus: "operational",
    });
    expect(mapCampusEvent(event(), instance, MIT)?.description).toBe("At MIT. An hour of chamber music.");
  });

  it("keeps out events for the school's own people, online-only events and academic business", () => {
    const communityOnly = { filters: { event_types: [{ name: "Performing Arts" }], event_audience: [{ name: "MIT Community" }] } };
    expect(mapCampusEvent(event(communityOnly), instance, MIT)).toBeNull();
    expect(mapCampusEvent(event({ experience: "virtual" }), instance, MIT)).toBeNull();
    expect(mapCampusEvent(event({ private: true }), instance, MIT)).toBeNull();
    expect(mapCampusEvent(event({ title: "Lie Groups Seminar" }), instance, MIT)).toBeNull();
    expect(mapCampusEvent(event({ title: "PhD Thesis Defense: Quantum Dots" }), instance, MIT)).toBeNull();
    expect(mapCampusEvent(event({ filters: { event_types: [{ name: "Career Development" }], event_audience: [{ name: "Public" }] } }), instance, MIT)).toBeNull();
  });

  it("reads each school's way of saying an event is public", () => {
    const neu = event({ filters: { event_types: [{ name: "Music" }] }, custom_fields: { is_this_a_public_event_yesno: "Yes" } });
    expect(isOpenToPublic(neu, null)).toBe(true);
    expect(isOpenToPublic({ ...neu, custom_fields: { is_this_a_public_event_yesno: "no" } }, null)).toBe(false);
    const bc = (openTo: string) => event({ filters: { event_types: [{ name: "Music" }] }, custom_fields: { open_to: openTo } });
    expect(isOpenToPublic(bc("Free and open to the public!"), null)).toBe(true);
    expect(isOpenToPublic(bc("Everyone"), null)).toBe(true);
    expect(isOpenToPublic(bc("Public, Registration required "), null)).toBe(true);
    expect(isOpenToPublic(bc("BC Community"), null)).toBe(false);
    expect(isOpenToPublic(bc("Not open to the public"), null)).toBe(false);
  });

  it("with nothing said about the audience, keeps leisure events but not talks", () => {
    const silent = { filters: { event_types: [{ name: "Film" }] } };
    expect(mapCampusEvent(event({ ...silent, title: "Movie night: Paddington" }), instance, MIT)?.category).toBe("Film");
    expect(mapCampusEvent(event({ filters: { event_types: [{ name: "Lecture" }] }, title: "Why cities flood" }), instance, MIT)).toBeNull();
  });

  it("leaves out away games, and keeps a home game", () => {
    const sports = { filters: { event_types: [{ name: "Athletics/Recreation" }], event_audience: [{ name: "Public" }] } };
    expect(mapCampusEvent(event({ ...sports, title: "Men's Track & Field at Sharon Invitational" }), instance, MIT)).toBeNull();
    expect(mapCampusEvent(event({ ...sports, title: "Women's Volleyball vs. Whittier College" }), instance, MIT)?.category).toBe("Sports");
  });

  it("places an all-day event at noon, with a note to check its hours", () => {
    const allDay = mapCampusEvent(event({ filters: { event_types: [{ name: "Exhibits" }], event_audience: [{ name: "Public" }] }, title: "Exhibition: Symbolist Art" }), { id: 9, start: "2026-12-04T00:00:00-05:00", all_day: true }, MIT);
    expect(allDay).toMatchObject({ startsAt: "2026-12-04T12:00:00-05:00", category: "Art", hoursNote: "Runs all day; check the event page for its hours." });
  });

  it("leaves out times nobody would show up at, and events for applicants", () => {
    const sports = { filters: { event_types: [{ name: "Athletics/Recreation" }], event_audience: [{ name: "Public" }] } };
    const at = (start: string) => ({ ...instance, start, end: undefined });
    // MIT's athletics listings carry a placeholder time of 1:00 AM.
    expect(mapCampusEvent(event({ ...sports, title: "Men's Soccer vs. Wheaton College" }), at("2026-12-03T06:00:00+00:00"), MIT)).toBeNull();
    expect(mapCampusEvent(event({ title: "A talk" }), at("2026-12-09T05:30:00-05:00"), MIT)).toBeNull();
    expect(mapCampusEvent(event(), at("2026-12-05T06:00:00-05:00"), MIT)).not.toBeNull();
    expect(mapCampusEvent(event(), at("2026-12-05T23:30:00-05:00"), MIT)).not.toBeNull();
    // An all-day event is placed at noon, whatever its listed start.
    expect(mapCampusEvent(event(), { ...at("2026-12-05T00:00:00-05:00"), all_day: true }, MIT)).not.toBeNull();
    for (const title of ["MBA Coffee Chat: Seaport", "Prospective Students Day", "Admitted Students Reception", "Coffee for applicants"]) {
      expect(mapCampusEvent(event({ title }), instance, MIT), title).toBeNull();
    }
  });

  it("keeps a called-off event in the catalog but never offers it", () => {
    expect(mapCampusEvent(event({ title: "CANCELLED: Concerts in the Chapel" }), instance, MIT)?.businessStatus).toBe("closed_permanently");
    expect(mapCampusEvent(event({ status: "canceled" }), instance, MIT)?.businessStatus).toBe("closed_permanently");
  });

  it("falls back to the campus for the place when the event gives none", () => {
    const bare = mapCampusEvent(event({ geo: null, location_name: "" }), instance, MIT);
    expect(bare).toMatchObject({ venueName: "MIT", address: "77 Massachusetts Ave, Cambridge", lat: 42.3592, lng: -71.0935 });
  });

  it("turns ticket prices into price levels", () => {
    expect(priceLevel(true, null)).toBe(0);
    expect(priceLevel(false, "Free with registration")).toBe(0);
    expect(priceLevel(false, "$12 general, $5 students")).toBe(1);
    expect(priceLevel(false, "$35")).toBe(2);
    expect(priceLevel(false, "$1,250")).toBe(4);
    expect(priceLevel(false, null)).toBeUndefined();
  });
});

describe("campus calendars, fetched", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads every page, and still returns the others when one calendar is down", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(url);
        const u = new URL(url);
        if (u.host === "events.bc.edu") return new Response("down", { status: 503 });
        const page = Number(u.searchParams.get("page"));
        const body = {
          events: [{ event: event({ id: page, title: `Concert ${u.host} ${page}`, event_instances: [{ event_instance: { ...instance, id: page } }] }) }],
          page: { current: page, total: 2 },
        };
        return Response.json(body);
      }),
    );
    const items = await campusSource.fetch();
    expect(items.map((i) => i.externalId).sort()).toEqual(["mit-1", "mit-2", "northeastern-1", "northeastern-2"]);
    expect(calls.every((c) => c.includes("days=14") && c.includes("pp=100"))).toBe(true);
  });
});

describe("OpenStreetMap, fetched", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("asks the configured server first, then each public one until one answers", async () => {
    vi.stubEnv("OVERPASS_URL", "https://overpass.example.org/api/interpreter");
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        asked.push(new URL(url).host);
        if (asked.length === 1) return new Response("busy", { status: 504 });
        if (asked.length === 2) throw new TypeError("fetch failed");
        expect(String(init?.body)).toMatch(/^data=/);
        expect(new Headers(init?.headers).get("User-Agent")).toMatch(/^Offhours\//);
        return Response.json({ elements: [{ type: "node", id: 1, lat: 42.3736, lon: -71.119, tags: { amenity: "cinema", name: "Brattle Theatre" } }] });
      }),
    );
    const places = await osmSource.fetch();
    expect(asked).toEqual(["overpass.example.org", "maps.vk.com", "overpass.private.coffee"]);
    expect(places.map((p) => p.title)).toEqual(["Brattle Theatre"]);
  });

  it("says which servers failed when none answers", async () => {
    vi.stubEnv("OVERPASS_URL", "");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 406 })));
    await expect(osmSource.fetch()).rejects.toThrow(/^No Overpass server answered \(maps\.vk\.com: 406; overpass\.private\.coffee: 406\)$/);
  });

  it.each([
    { elements: [] },
    { elements: [{ type: "node", id: 9, lat: 42.3736, lon: -71.119, tags: { amenity: "cinema", name: "Partial Cinema" } }] },
  ])(
    "retries a server-side timeout even when HTTP 200 contains partial places ($elements)",
    async ({ elements }) => {
      const fetch = vi.fn()
        .mockResolvedValueOnce(Response.json({ elements, remark: "runtime error: Query timed out" }))
        .mockResolvedValueOnce(Response.json({ elements: [element({ amenity: "cinema", name: "Complete Cinema" })] }));
      vi.stubGlobal("fetch", fetch);
      expect((await osmSource.fetch()).map((p) => p.title)).toEqual(["Complete Cinema"]);
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it.each([{}, { elements: null }, { elements: {} }, null])(
    "retries an invalid response instead of reporting an empty catalog (%j)",
    async (payload) => {
      const fetch = vi.fn()
        .mockResolvedValueOnce(Response.json(payload))
        .mockResolvedValueOnce(Response.json({ elements: [element({ amenity: "cinema", name: "Valid Cinema" })] }));
      vi.stubGlobal("fetch", fetch);
      expect((await osmSource.fetch()).map((p) => p.title)).toEqual(["Valid Cinema"]);
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it("reports runtime errors when every server returns HTTP 200 with an error", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ elements: [], remark: "runtime error: out of memory" })));
    await expect(osmSource.fetch()).rejects.toThrow(/No Overpass server answered .*out of memory/);
  });

  it("accepts a genuinely empty result without asking more servers", async () => {
    const fetch = vi.fn(async () => Response.json({ elements: [] }));
    vi.stubGlobal("fetch", fetch);
    expect(await osmSource.fetch()).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("falls back when the configured URL is malformed", async () => {
    vi.stubEnv("OVERPASS_URL", "not a URL");
    const fetch = vi.fn(async () => Response.json({ elements: [] }));
    vi.stubGlobal("fetch", fetch);
    expect(await osmSource.fetch()).toEqual([]);
    expect(fetch).toHaveBeenCalledWith("https://maps.vk.com/osm/tools/overpass/api/interpreter", expect.any(Object));
  });

  it("leaves time for every distinct server when earlier requests time out", async () => {
    vi.stubEnv("OVERPASS_URL", "https://overpass.example.org/api/interpreter");
    let now = 0;
    const timeouts: number[] = [];
    const queryTimeouts: number[] = [];
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      timeouts.push(ms);
      return new AbortController().signal;
    });
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const query = new URLSearchParams(String(init?.body)).get("data")!;
      queryTimeouts.push(Number(/\[timeout:(\d+)\]/.exec(query)![1]) * 1_000);
      now += timeouts.at(-1)!;
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    vi.stubGlobal("fetch", fetch);
    await expect(osmSource.fetch()).rejects.toThrow(/No Overpass server answered/);
    expect(fetch.mock.calls.map(([url]) => new URL(url).host)).toEqual([
      "overpass.example.org", "maps.vk.com", "overpass.private.coffee",
    ]);
    queryTimeouts.forEach((timeout, i) => expect(timeout).toBeLessThan(timeouts[i]));
    expect(now).toBeLessThanOrEqual(180_000);
  });
});
