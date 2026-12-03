import type { PGlite } from "@electric-sql/pglite";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ActivityInput } from "@/lib/integrations/sources";

/**
 * The catalog with live sources (0007): the new sources are accepted, a
 * search's own rows come before the limit can cut them off, and places that
 * a source stops listing are retired, but never on a run that looks cut short.
 */

const feed = vi.hoisted(() => ({ osm: [] as ActivityInput[], campus: [] as ActivityInput[], campusDown: false }));

vi.mock("@/lib/integrations/osm", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/integrations/osm")>();
  return { ...real, osmSource: { ...real.osmSource, enabled: () => true, fetch: async () => feed.osm } };
});
vi.mock("@/lib/integrations/campus", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/integrations/campus")>();
  const fetchCampus = async () => {
    if (feed.campusDown) throw new Error("calendar down");
    return feed.campus;
  };
  return { ...real, campusSource: { ...real.campusSource, enabled: () => true, fetch: fetchCampus } };
});

import { ingestAll } from "@/lib/integrations/catalog";
import { countOperational, retireUnseen, upsertActivities } from "@/lib/integrations/sources";
import { loadActivities } from "@/lib/matcher/candidates";
import { createDatabase, fakeSupabase, runMigration, signUp } from "./harness";

const NOW = new Date();
const inHours = (h: number) => new Date(NOW.getTime() + h * 3_600_000).toISOString();
const WINDOW = { from: NOW, to: new Date(NOW.getTime() + 6 * 3_600_000) };
const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

const place = (key: string, over: Partial<ActivityInput> = {}): ActivityInput => ({
  source: "osm",
  externalId: `node/${key}`,
  title: `Place ${key}`,
  tags: [],
  groupFit: ["solo", "small_group", "open"],
  isPublicVenue: true,
  area: "Back Bay",
  lat: 42.35,
  lng: -71.08,
  ...over,
});

let db: PGlite;
let admin: SupabaseClient;
let user: SupabaseClient;

beforeAll(async () => {
  vi.stubEnv("VOYAGE_API_KEY", "");
  db = await createDatabase();
  admin = fakeSupabase(db, { role: "service_role", userId: null });
  user = fakeSupabase(db, { role: "authenticated", userId: await signUp(db, "sam@mit.edu") });
});

afterAll(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("live sources", () => {
  it("accepts places from OpenStreetMap and events from campus calendars, and no other source", async () => {
    const concert = place("mit-1", { source: "campus", externalId: "mit-1", title: "Chapel concert", startsAt: inHours(2), area: "Kendall Square" });
    expect(await upsertActivities(admin, [place("accept-1"), concert])).toBe(2);
    await expect(db.query("insert into public.activities (source, external_id, title) values ('scraped', 'x', 'X')")).rejects.toThrow(/activities_source_check/);
  });

  it("can run 0007 again", async () => {
    await runMigration(db, "0007_live_sources.sql");
    await expect(db.query("insert into public.activities (source, external_id, title) values ('scraped', 'y', 'Y')")).rejects.toThrow(/activities_source_check/);
  });
});

describe("a focused search of a large catalog", () => {
  beforeAll(async () => {
    const filler = Array.from({ length: 40 }, (_, i) => place(`filler-${i}`));
    await upsertActivities(admin, [
      ...filler,
      place("brattle", { title: "Brattle Theatre", category: "Film", tags: ["film", "cinema"], area: "Harvard Square" }),
      place("bookstore", { title: "Harvard Book Store", category: "Books", tags: ["books"], area: "Harvard Square" }),
      place("coolidge", { title: "Coolidge Corner Theatre", category: "Film", tags: ["film"], area: "Coolidge Corner" }),
      place("sale", { title: "Pay 50% less on Tuesdays", category: "Cafe", tags: ["cafe"] }),
      place("gig", { title: "Jazz night", category: "Music", startsAt: inHours(3) }),
    ]);
  });

  const search = async (args: Record<string, unknown>) => {
    const { data, error } = await user.rpc("candidate_activities", { p_from: WINDOW.from.toISOString(), p_to: WINDOW.to.toISOString(), ...args });
    expect(error).toBeNull();
    return (data as { title: string }[]).map((r) => r.title);
  };

  it("puts the rows near the place asked for first, those about the thing asked for next, then events", async () => {
    const titles = await search({ p_limit: 5, p_terms: ["film", "cinema"], p_near: ["cambridge", "harvard square"] });
    expect(titles.slice(0, 3)).toEqual(["Brattle Theatre", "Harvard Book Store", "Coolidge Corner Theatre"]);
    // The remaining two are the soonest events.
    expect(titles.slice(3)).toEqual(["Chapel concert", "Jazz night"]);
  });

  it("reads % in a search as a percent sign, not as anything", async () => {
    expect((await search({ p_limit: 1, p_terms: ["%"] }))[0]).toBe("Pay 50% less on Tuesdays");
  });

  it("still answers a call without the search inputs, events first", async () => {
    const titles = await search({ p_limit: 2 });
    expect(titles).toEqual(["Chapel concert", "Jazz night"]);
  });

  it("reaches the matcher through the app's own loader", async () => {
    const found = await loadActivities(user, WINDOW, { terms: ["film"], near: ["harvard square"] });
    expect(found[0].title).toBe("Brattle Theatre");
    expect(found.length).toBeGreaterThan(40);
  });
});

describe("retiring places a source no longer lists", () => {
  it("closes only that source's unseen places, and opens one again when it comes back", async () => {
    await upsertActivities(admin, [place("r-a"), place("r-b"), place("r-c"), place("r-seed", { source: "seed", externalId: "r-seed" })]);
    await pause();
    const since = new Date().toISOString();
    await pause();
    const before = await countOperational(admin, "osm");
    await upsertActivities(admin, [place("r-a"), place("r-b")]);

    // A signed-in user cannot retire anything.
    expect(await retireUnseen(user, "osm", since).catch(() => 0)).toBe(0);
    expect(await countOperational(admin, "osm")).toBe(before);

    expect(await retireUnseen(admin, "osm", since)).toBe(before - 2);
    expect(await countOperational(admin, "osm")).toBe(2);
    expect(await countOperational(admin, "seed")).toBeGreaterThanOrEqual(1);
    const titles = (await loadActivities(user, WINDOW)).map((c) => c.title);
    expect(titles).toContain("Place r-a");
    expect(titles).not.toContain("Place r-c");

    await upsertActivities(admin, [place("r-c")]);
    expect(await countOperational(admin, "osm")).toBe(3);
  });
});

describe("a full ingest run", () => {
  it("retires what a complete run left out, keeps everything after a thin run, and survives a source being down", async () => {
    const fresh = await createDatabase();
    const adminDb = fakeSupabase(fresh, { role: "service_role", userId: null });
    const five = ["a", "b", "c", "d", "e"].map((k) => place(`run-${k}`));
    feed.campus = [place("neu-1", { source: "campus", externalId: "northeastern-1", title: "Gallery opening", startsAt: inHours(4) })];

    feed.osm = five;
    expect(await ingestAll(adminDb, { only: ["osm", "campus"] })).toEqual({ osm: 5, campus: 1 });

    // One place gone upstream: four of five is a complete run, so it is retired.
    await pause();
    feed.osm = five.slice(0, 4);
    expect(await ingestAll(adminDb, { only: ["osm"] })).toEqual({ osm: 4, "osm retired": 1 });
    expect(await countOperational(adminDb, "osm")).toBe(4);

    // A server cutting its answer short returns one place: nothing is retired.
    await pause();
    feed.osm = five.slice(0, 1);
    expect(await ingestAll(adminDb, { only: ["osm"] })).toEqual({ osm: 1, "osm retired": "skipped (run looked incomplete)" });
    expect(await countOperational(adminDb, "osm")).toBe(4);

    // A calendar that is down is reported, and the other sources still run.
    await pause();
    feed.osm = five.slice(0, 4);
    feed.campusDown = true;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const report = await ingestAll(adminDb, { only: ["osm", "campus"] });
    expect(report).toMatchObject({ osm: 4, campus: "failed: calendar down" });
    feed.campusDown = false;
    await fresh.close();
  });

  it("writes nothing on a dry run", async () => {
    feed.osm = [place("dry-1")];
    feed.campus = [];
    expect(await ingestAll(null, { dryRun: true, only: ["osm", "campus"] })).toEqual({ osm: 1, campus: 0 });
  });
});
