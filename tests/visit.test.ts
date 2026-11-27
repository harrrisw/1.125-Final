import { describe, expect, it } from "vitest";
import { COMMUNITY } from "@/lib/config";
import { formatVisit } from "@/lib/format";
import { mapOpeningHours } from "@/lib/integrations/places";
import { activityInWindow } from "@/lib/explore";
import { rank, scoreCandidate } from "@/lib/matcher/score";
import {
  firstSlot,
  openIntervals,
  parseOpeningHours,
  planVisit,
  sunTimes,
  travelLeg,
  withVisits,
  type VisitContext,
} from "@/lib/matcher/visit";
import type { Candidate, CurrentState, OpeningHours } from "@/lib/types";

/** A wall-clock time in Boston. November 2026 is Eastern Standard Time (UTC-5). */
const boston = (local: string) => new Date(`${local}:00-05:00`);
const clock = (ms: number) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: COMMUNITY.timezone,
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ms));

const TUE_2PM = boston("2026-11-24T14:00");
const MON_2PM = boston("2026-11-23T14:00");

const MUSEUM_HOURS: OpeningHours = {
  weekly: Object.fromEntries(
    ["tue", "wed", "thu", "fri", "sat", "sun"].map((d) => [d, [["10:00", "17:00"]]]),
  ),
};

function place(overrides: Partial<Candidate> = {}): Candidate {
  return {
    id: "harvard-art-museums",
    kind: "activity",
    title: "Harvard Art Museums",
    description: null,
    category: "Museum",
    tags: [],
    venueName: null,
    area: "Cambridge",
    // About 2.3 km from the community center, near MIT.
    lat: 42.3742,
    lng: -71.1146,
    startsAt: null,
    durationMinutes: 90,
    energy: 2,
    noise: 1,
    groupFit: ["solo"],
    url: null,
    openingHours: MUSEUM_HOURS,
    interestSim: 0,
    dislikeSim: 0,
    ...overrides,
  };
}

function ctx(from: Date, hours = 4, timeBudgetMinutes: number | null = null): VisitContext {
  return {
    window: { from, to: new Date(from.getTime() + hours * 3_600_000) },
    origin: COMMUNITY.center,
    timeBudgetMinutes,
  };
}

describe("sunrise and sunset", () => {
  const minutesOfDay = (ms: number) => {
    const [h, m] = new Intl.DateTimeFormat("en-GB", {
      timeZone: COMMUNITY.timezone,
      hour: "2-digit",
      minute: "2-digit",
    })
      .format(new Date(ms))
      .split(":")
      .map(Number);
    return h * 60 + m;
  };

  it("matches published Boston times within a few minutes", () => {
    // Published: Nov 26 sunrise 6:51 AM, sunset 4:14 PM; Jun 21 sunrise 5:07 AM, sunset 8:25 PM.
    const nov = sunTimes({ year: 2026, month: 11, day: 26 }, COMMUNITY.center);
    expect(Math.abs(minutesOfDay(nov.rise) - (6 * 60 + 51))).toBeLessThanOrEqual(5);
    expect(Math.abs(minutesOfDay(nov.set) - (16 * 60 + 14))).toBeLessThanOrEqual(5);
    const jun = sunTimes({ year: 2026, month: 6, day: 21 }, COMMUNITY.center);
    expect(Math.abs(minutesOfDay(jun.rise) - (5 * 60 + 7))).toBeLessThanOrEqual(5);
    expect(Math.abs(minutesOfDay(jun.set) - (20 * 60 + 25))).toBeLessThanOrEqual(5);
  });
});

describe("opening hours", () => {
  it("reads closed days, late nights past midnight, and dusk", () => {
    const lateNight: OpeningHours = { weekly: { fri: [["19:00", "01:00"]] } };
    const fri = boston("2026-11-27T12:00").getTime();
    const sun = boston("2026-11-29T12:00").getTime();
    const spans = openIntervals(lateNight, fri, sun, COMMUNITY.center);
    expect(spans.map((s) => [clock(s.start), clock(s.end)])).toEqual([["Fri 7:00 PM", "Sat 1:00 AM"]]);

    const park = openIntervals({ daylight: true }, boston("2026-11-26T00:00").getTime(), boston("2026-11-26T23:59").getTime(), COMMUNITY.center);
    expect(park).toHaveLength(1);
    expect(clock(park[0].end)).toMatch(/^Thu 4:1\d PM$/);
  });

  it("finds the first time a place is open long enough", () => {
    const spans = [{ start: 100, end: 200 }, { start: 300, end: 600 }];
    expect(firstSlot(spans, 150, 1000, 60)).toEqual({ start: 300, end: 600 });
    expect(firstSlot(spans, 150, 1000, 40)).toEqual({ start: 150, end: 200 });
    expect(firstSlot(spans, 150, 250, 60)).toBeNull();
  });

  it("treats malformed hours from the database as unknown", () => {
    expect(parseOpeningHours({ weekly: { mon: [["9am", "5pm"]] } })).toBeNull();
    expect(parseOpeningHours(null)).toBeNull();
    expect(parseOpeningHours({ daylight: true })).toEqual({ daylight: true });
  });

  it("reads Google's weekly periods, including around-the-clock and past-midnight ones", () => {
    expect(
      mapOpeningHours([
        { open: { day: 5, hour: 19 }, close: { day: 6, hour: 1 } },
        { open: { day: 1, hour: 9, minute: 30 }, close: { day: 1, hour: 17 } },
      ]),
    ).toEqual({ weekly: { fri: [["19:00", "01:00"]], mon: [["09:30", "17:00"]] } });
    expect(mapOpeningHours([{ open: { day: 0, hour: 0 } }])).toEqual({});
    expect(mapOpeningHours(undefined)).toBeUndefined();
  });
});

describe("travel", () => {
  it("walks short distances and takes transit for longer ones", () => {
    expect(travelLeg(0.8, TUE_2PM.getTime())).toEqual({ minutes: 13, mode: "walk" });
    expect(travelLeg(8, TUE_2PM.getTime())).toEqual({ minutes: 43, mode: "transit" });
  });

  it("only walks after the trains stop, and not far", () => {
    const late = boston("2026-11-25T01:30").getTime();
    expect(travelLeg(0.8, late)).toEqual({ minutes: 13, mode: "walk" });
    expect(travelLeg(8, late)).toBeNull();
  });
});

describe("whether a visit works", () => {
  it("offers an open museum with its closing time and the trip", () => {
    const visit = planVisit(place(), ctx(TUE_2PM));
    expect(visit).toMatchObject({ travelMode: "transit", travelMinutes: 21 });
    expect(clock(new Date(visit!.openUntil!).getTime())).toBe("Tue 5:00 PM");
    expect(formatVisit(visit!)).toBe("Open until 5 PM · about 21 min by transit");
  });

  it("drops it on the day it is closed, or when it closes before you could stay an hour", () => {
    expect(planVisit(place(), ctx(MON_2PM, 3))).toBeNull();
    expect(planVisit(place(), ctx(boston("2026-11-24T16:00"), 3))).toBeNull();
    // A four-hour window starting Monday evening does not reach Tuesday's opening.
    expect(planVisit(place(), ctx(boston("2026-11-23T20:00")))).toBeNull();
  });

  it("waits for the opening when the window allows", () => {
    const visit = planVisit(place(), ctx(boston("2026-11-24T08:00"), 4));
    expect(clock(new Date(visit!.arrive).getTime())).toBe("Tue 10:00 AM");
  });

  it("drops a dusk-to-dawn park after sunset and keeps it in the afternoon", () => {
    const park = place({ id: "fresh-pond", openingHours: { daylight: true }, durationMinutes: 60 });
    expect(planVisit(park, ctx(boston("2026-11-24T16:30"), 3))).toBeNull();
    expect(planVisit(park, ctx(boston("2026-11-24T13:00"), 3))).not.toBeNull();
  });

  it("drops a far place once the trains stop, even when it has no hours", () => {
    const far = place({ id: "fells", lat: 42.4433, lng: -71.1003, openingHours: null });
    expect(planVisit(far, ctx(boston("2026-11-25T01:00"), 3))).toBeNull();
    expect(planVisit(far, ctx(boston("2026-11-24T23:00"), 1))).toBeNull(); // no way back after 12:30 AM
    expect(planVisit(far, ctx(TUE_2PM))).not.toBeNull();
  });

  it("drops what the free time cannot cover there and back", () => {
    const far = place({ id: "fells", lat: 42.4433, lng: -71.1003, openingHours: null, durationMinutes: 180 });
    expect(planVisit(far, ctx(TUE_2PM, 4, 60))).toBeNull();
    expect(planVisit(place({ lat: 42.362, lng: -71.09 }), ctx(TUE_2PM, 4, 60))).not.toBeNull();
  });

  it("needs you to make an event's start, and offers places without a location", () => {
    const soon = place({ startsAt: new Date(TUE_2PM.getTime() + 15 * 60_000).toISOString(), lat: 42.4433, lng: -71.1003 });
    const later = place({ startsAt: new Date(TUE_2PM.getTime() + 2 * 3_600_000).toISOString(), lat: 42.4433, lng: -71.1003 });
    expect(planVisit(soon, ctx(TUE_2PM))).toBeNull();
    expect(planVisit(later, ctx(TUE_2PM))).not.toBeNull();
    expect(planVisit(place({ lat: null, lng: null }), ctx(TUE_2PM))).toMatchObject({ travelMinutes: null });
  });

  it("attaches the visit to what it keeps", () => {
    const kept = withVisits([place(), place({ id: "closed", openingHours: { weekly: {} } })], ctx(TUE_2PM));
    expect(kept.map((c) => c.id)).toEqual(["harvard-art-museums"]);
    expect(kept[0].visit?.travelMinutes).toBe(21);
  });

  it("checks hours for browsing too, without a travel check", () => {
    const tonight = { from: boston("2026-11-24T19:00"), to: boston("2026-11-25T03:00"), label: "Tonight" };
    expect(activityInWindow(place(), tonight)).toBe(false);
    expect(activityInWindow(place({ openingHours: { weekly: { tue: [["19:00", "23:00"]] } } }), tonight)).toBe(true);
    expect(activityInWindow(place({ openingHours: null }), tonight)).toBe(true);
  });
});

describe("ranking with memory left out", () => {
  const state: CurrentState = {
    mood: ["tired"],
    energy: 2,
    social: "solo",
    timeBudgetMinutes: 120,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };

  it("ignores interests and dislikes, and keeps the mood", () => {
    const liked = place({ id: "liked", interestSim: 0.9, energy: 4, noise: 4 });
    const fits = place({ id: "fits", interestSim: 0.1, energy: 2, noise: 1 });
    expect(rank([liked, fits], state, "profile_only")[0].candidate.id).toBe("liked");
    expect(rank([liked, fits], state, "no_memory")[0].candidate.id).toBe("fits");
    expect(scoreCandidate(place({ dislikeSim: 0.95 }), state, "no_memory").penalty).toBe(0);
  });

  it("counts the trip there and back against the free time", () => {
    const nearby = place({ durationMinutes: 90, visit: { arrive: "", openUntil: null, travelMinutes: 5, travelMode: "walk" } });
    const across = place({ durationMinutes: 90, visit: { arrive: "", openUntil: null, travelMinutes: 40, travelMode: "transit" } });
    expect(scoreCandidate(nearby, state).mood).toBeGreaterThan(scoreCandidate(across, state).mood);
  });
});
