import { afterEach, describe, expect, it } from "vitest";
import { computePilotReport, rate, type PilotData } from "@/lib/pilot-metrics";
import { variantFor } from "@/lib/telemetry";

const saved = { ...process.env };
afterEach(() => {
  for (const key of ["OFFHOURS_RANKER_VARIANT", "OFFHOURS_PILOT_ARMS", "OFFHOURS_PILOT_SALT"]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("ranking version per person", () => {
  const ids = Array.from({ length: 400 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);

  it("gives everyone the same version unless the pilot split is on", () => {
    delete process.env.OFFHOURS_RANKER_VARIANT;
    expect(variantFor(ids[0])).toBe("mood_profile");
    process.env.OFFHOURS_RANKER_VARIANT = "no_memory";
    expect(new Set(ids.map(variantFor))).toEqual(new Set(["no_memory"]));
    process.env.OFFHOURS_RANKER_VARIANT = "nonsense";
    expect(variantFor(ids[0])).toBe("mood_profile");
  });

  it("splits people about evenly between the two arms, and keeps each person in theirs", () => {
    process.env.OFFHOURS_RANKER_VARIANT = "split";
    const first = ids.map(variantFor);
    expect(ids.map(variantFor)).toEqual(first);
    const memory = first.filter((v) => v === "mood_profile").length;
    expect(new Set(first)).toEqual(new Set(["mood_profile", "no_memory"]));
    expect(memory / ids.length).toBeGreaterThan(0.4);
    expect(memory / ids.length).toBeLessThan(0.6);
  });

  it("uses the arms named in OFFHOURS_PILOT_ARMS when there are at least two valid ones", () => {
    process.env.OFFHOURS_RANKER_VARIANT = "split";
    process.env.OFFHOURS_PILOT_ARMS = "mood_profile, profile_only";
    expect(new Set(ids.map(variantFor))).toEqual(new Set(["mood_profile", "profile_only"]));
    process.env.OFFHOURS_PILOT_ARMS = "mood_profile, typo";
    expect(new Set(ids.map(variantFor))).toEqual(new Set(["mood_profile", "no_memory"]));
  });
});

describe("rates with small numbers", () => {
  it("gives a Wilson interval, and nothing when there is nothing to divide by", () => {
    const r = rate(3, 10);
    expect(r.rate).toBeCloseTo(0.3);
    expect(r.low).toBeCloseTo(0.108, 2);
    expect(r.high).toBeCloseTo(0.603, 2);
    expect(rate(0, 0)).toEqual({ count: 0, of: 0, rate: null, low: null, high: null });
  });
});

describe("the pilot's definitions", () => {
  const at = (day: number, hour = 12) => new Date(Date.UTC(2026, 11, day, hour)).toISOString();
  const base: PilotData = {
    window: { from: new Date(Date.UTC(2026, 11, 1, 5)), to: new Date(Date.UTC(2026, 11, 15, 5)) },
    // "staff" is on the exclusion list, so the script leaves it out of the cohort.
    cohort: ["ana", "ben", "cal", "dee", "eve"],
    chatMessages: [
      { userId: "ana", at: at(2) },
      { userId: "ben", at: at(3) },
      { userId: "dee", at: at(20) }, // after the window: dee is not active
      { userId: "staff", at: at(2) },
    ],
    posts: [
      { id: "trivia", authorId: "cal", type: "plan", createdAt: at(4), startsAt: at(6) },
      { id: "solo-walk", authorId: "eve", type: "plan", createdAt: at(4), startsAt: at(7) },
      { id: "rained-out", authorId: "staff", type: "plan", createdAt: at(4), startsAt: at(8) },
      { id: "old", authorId: "cal", type: "plan", createdAt: at(1, 0), startsAt: at(1, 1) },
    ],
    memberships: [
      { postId: "trivia", userId: "cal", role: "host", joinedAt: at(4) },
      { postId: "trivia", userId: "ben", role: "member", joinedAt: at(5) },
      { postId: "trivia", userId: "staff", role: "member", joinedAt: at(5) },
      { postId: "solo-walk", userId: "eve", role: "host", joinedAt: at(4) },
      { postId: "rained-out", userId: "staff", role: "host", joinedAt: at(4) },
      { postId: "rained-out", userId: "ana", role: "member", joinedAt: at(5) },
    ],
    recEvents: [
      // Ana's search: two picks, she taps one two hours later. A hit.
      { userId: "ana", event: "impression", variant: "mood_profile", activityId: "museum", postId: null, sourceMessageId: "m1", at: at(2) },
      { userId: "ana", event: "impression", variant: "mood_profile", activityId: "cafe", postId: null, sourceMessageId: "m1", at: at(2) },
      { userId: "ana", event: "click", variant: "mood_profile", activityId: "cafe", postId: null, sourceMessageId: null, at: at(2, 14) },
      // Ben's search: nothing he acts on in time. Ana tapping the same place does not count for Ben.
      { userId: "ben", event: "impression", variant: "no_memory", activityId: "park", postId: null, sourceMessageId: "m2", at: at(3) },
      { userId: "ana", event: "click", variant: "mood_profile", activityId: "park", postId: null, sourceMessageId: null, at: at(3, 13) },
      { userId: "ben", event: "click", variant: "no_memory", activityId: "park", postId: null, sourceMessageId: null, at: at(4, 13) },
      // Ben's second search: he joins the plan it showed. A hit.
      { userId: "ben", event: "impression", variant: "no_memory", activityId: null, postId: "trivia", sourceMessageId: "m3", at: at(5, 10) },
      { userId: "ben", event: "join", variant: "no_memory", activityId: null, postId: "trivia", sourceMessageId: null, at: at(5) },
    ],
    checkins: [
      { postId: "trivia", userId: "cal", answer: "went" },
      { postId: "trivia", userId: "ben", answer: "went" },
      { postId: "rained-out", userId: "ana", answer: "cancelled" },
    ],
    memoryFeedback: [
      { verdict: "confirmed", at: at(2) },
      { verdict: "confirmed", at: at(3) },
      { verdict: "confirmed", at: at(4) },
      { verdict: "corrected", at: at(5) },
      { verdict: "rejected", at: at(20) }, // after the window
    ],
    safety: { reports: 0, blocks: 1, failedDrafts: 2, unintendedPosts: 0 },
  };

  it("counts as active only people who chatted, posted or joined during the window", () => {
    const r = computePilotReport(base);
    expect(r.cohort).toBe(5);
    // ana (chat, join), ben (chat, join), cal and eve (posted). Not dee, not staff.
    expect(r.active).toBe(4);
  });

  it("divides people who joined someone else's plan by the active people", () => {
    const r = computePilotReport(base);
    // ben joined cal's plan, ana joined staff's. Hosting your own does not count.
    expect(r.joinRate).toMatchObject({ count: 2, of: 4, rate: 0.5 });
    expect(r.joinRateOfSignups).toMatchObject({ count: 2, of: 5 });
    expect(r.hosts).toBe(2);
  });

  it("calls an outing successful when two people went, one of them a joiner", () => {
    const r = computePilotReport(base);
    // trivia (ben joined, both went) and rained-out (ana joined, cancelled). Not
    // solo-walk (nobody joined) or old (started before the window).
    expect(r.outings).toBe(2);
    expect(r.successfulOutings).toBe(1);
    expect(r.cancelledOutings).toBe(1);
    // 3 of the 5 members of those outings answered.
    expect(r.checkinResponse).toMatchObject({ count: 3, of: 5 });
  });

  it("counts a search as a hit only if the same person acts on one of its picks within a day", () => {
    const r = computePilotReport(base);
    expect(r.arms).toEqual([
      expect.objectContaining({ variant: "mood_profile", people: 1, searches: 1, hitRate: expect.objectContaining({ count: 1, of: 1 }) }),
      expect.objectContaining({ variant: "no_memory", people: 1, searches: 2, hitRate: expect.objectContaining({ count: 1, of: 2 }) }),
    ]);
  });

  it("reports how many reviewed memories were kept as written", () => {
    const r = computePilotReport(base);
    expect(r.memoryFeedback).toEqual({ confirmed: 3, corrected: 1, rejected: 0 });
    expect(r.memoryKept).toMatchObject({ count: 3, of: 4 });
  });
});
