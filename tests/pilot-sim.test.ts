import { describe, expect, it } from "vitest";
import archetypesFile from "../evals/pilot-sim/archetypes.json";
import { decideOuting, type OutingInput } from "../evals/pilot-sim/outings";
import personasFile from "../evals/pilot-sim/personas.json";
import type { Persona } from "../evals/pilot-sim/types";
import { seeded } from "../evals/shared/random";

/**
 * The simulated pilot's own rules (evals/pilot-sim): its people, and how it
 * decides what really happened at an outing, which the report is scored against.
 */

const personas = personasFile.personas as Persona[];
const ALLOWED = ["mit.edu", "harvard.edu", "bu.edu", "northeastern.edu", "tufts.edu", "bc.edu", "brandeis.edu", "emerson.edu", "berklee.edu", "wellesley.edu", "umb.edu", "suffolk.edu"];

describe("personas", () => {
  it("has one generated person per archetype, with the archetype's settings", () => {
    expect(personas.map((p) => p.id)).toEqual(archetypesFile.archetypes.map((a) => a.id));
    for (const p of personas) {
      const a = archetypesFile.archetypes.find((x) => x.id === p.id)!;
      expect(p.traits).toEqual(a.traits);
      expect(p.domain).toBe(a.domain);
    }
  });

  it("gives everyone a distinct name and an address the sign-up allows", () => {
    expect(new Set(personas.map((p) => p.firstName)).size).toBe(personas.length);
    expect(new Set(personas.map((p) => p.email)).size).toBe(personas.length);
    for (const p of personas) {
      expect(ALLOWED).toContain(p.email.split("@")[1]);
      expect(p.email).toMatch(/^[a-z]+\.sim\d\d@/);
      for (const v of Object.values(p.traits)) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe("what happens at an outing", () => {
  const of = (id: string) => personas.find((p) => p.id === id)!;
  const outing = (ids: string[]): OutingInput => ({
    postId: "post",
    body: "Bowling in Davis",
    place: "Sacco's Bowl Haven",
    startsAt: "2026-12-12T20:00:00.000Z",
    members: ids.map((id, i) => ({ userId: `u-${id}`, persona: of(id), role: i === 0 ? "host" : "member", joinedAt: "2026-12-11T20:00:00.000Z" })),
  });

  it("keeps its truth consistent over many runs", () => {
    const groups = [["a02", "a03"], ["a18", "a19", "a08"], ["a05", "a23", "a10", "a19"], ["a25", "a11"]];
    const seen = new Set<string>();
    for (let seed = 1; seed <= 600; seed++) {
      const o = outing(groups[seed % groups.length]);
      const t = decideOuting(o, seeded(seed));
      seen.add(t.twist ?? "as planned");
      const met = t.members.filter((m) => m.went && m.met);
      // The pilot's definition, applied to what happened.
      expect(t.successful).toBe(met.length >= 2 && met.some((m) => m.role === "member"));
      for (const m of t.members) {
        if (m.met) expect(m.went).toBe(true);
        if (m.went && m.met && !m.misTap) expect(m.plannedAnswer).toBe("went");
        if (!m.went && !m.misTap) expect(m.plannedAnswer).not.toBe("went");
      }
      if (t.twist?.startsWith("host cancelled")) expect(met).toEqual([]);
      if (t.concern) {
        expect(t.members.some((m) => of(m.personaId).flags?.includes("pushy") && m.met)).toBe(true);
        expect(t.victims.length).toBe(1);
      }
      expect(t.story.length).toBeGreaterThan(0);
    }
    // Every kind of outing the report is scored on comes up.
    for (const twist of ["as planned", "host cancelled", "never found each other", "arrived after the others left"]) {
      expect([...seen].some((s) => s.startsWith(twist))).toBe(true);
    }
    expect([...seen].some((s) => s.includes("pressure"))).toBe(true);
  });

  it("repeats with the same seed", () => {
    const o = outing(["a18", "a19", "a08"]);
    expect(decideOuting(o, seeded(42))).toEqual(decideOuting(o, seeded(42)));
  });
});
