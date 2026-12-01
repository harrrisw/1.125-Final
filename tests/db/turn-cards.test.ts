import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { runTurn } from "@/lib/agent/run";
import { loadSeedActivities } from "@/lib/integrations/seed";
import { upsertActivities } from "@/lib/integrations/sources";
import type { Pick } from "@/lib/matcher/rerank";
import type { Candidate, TurnEvent } from "@/lib/types";
import { createDatabase, fakeSupabase, signUp } from "./harness";

/**
 * A turn that searches three times (an outing with stops) against the real
 * schema, with the model and the matcher's results stood in: the pick cards
 * wait for the reply, it shows only the three it names, and only those three
 * are logged as impressions and saved with the message.
 */

const fake = vi.hoisted(() => {
  const picksFor = new Map<string, unknown>();
  let reply = "";
  const stream = (text: string) => {
    let onText: ((delta: string) => void) | null = null;
    return {
      on(event: string, handler: (delta: string) => void) {
        if (event === "text") onText = handler;
        return this;
      },
      async finalMessage() {
        if (text) onText?.(text);
        return { stop_reason: "end_turn" };
      },
    };
  };
  type Tool = { name: string; run: (input: unknown) => Promise<string> };
  // As the SDK's runner does: a response that calls tools, the tools, then the next response.
  async function* runner(params: { tools: Tool[] }) {
    yield stream("");
    const find = params.tools.find((t) => t.name === "find_activities")!;
    for (const looking_for of ["art", "a walk", "a film"]) await find.run({ looking_for, near: "Cambridge" });
    yield stream(reply);
  }
  return {
    picksFor,
    setReply: (text: string) => (reply = text),
    client: { beta: { messages: { toolRunner: runner } } },
  };
});

vi.mock("@/lib/llm/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/llm/client")>()),
  anthropic: () => fake.client,
}));
vi.mock("@/lib/understand/extract", () => ({
  extractTurn: async () => {
    throw new Error("no model in this test");
  },
}));
vi.mock("@/lib/matcher", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/matcher")>()),
  findPicks: async (_db: unknown, _userId: string, input: { lookingFor?: string; now?: Date }) => {
    const now = input.now ?? new Date();
    return {
      window: { from: now, to: new Date(now.getTime() + 6 * 3_600_000) },
      variant: "mood_profile",
      considered: 12,
      matched: { lookingFor: true, near: true },
      picks: fake.picksFor.get(input.lookingFor ?? "") ?? [],
    };
  },
}));

let db: PGlite;
let sam: string;
const ids = new Map<string, string>();

const candidate = (title: string, venueName: string): Candidate => ({
  id: ids.get(title)!,
  kind: "activity",
  title,
  description: null,
  category: null,
  tags: [],
  venueName,
  area: "Cambridge",
  lat: null,
  lng: null,
  startsAt: null,
  durationMinutes: 60,
  energy: null,
  noise: null,
  groupFit: [],
  url: null,
  interestSim: 0,
  dislikeSim: 0,
});
const picks = (...cs: Candidate[]): Pick[] =>
  cs.map((c, i) => ({ rank: i + 1, candidate: c, score: { interest: 0, mood: 0, social: 0, penalty: 0, total: 1 - i / 10 }, reason: "fits" }));

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubEnv("VOYAGE_API_KEY", "");
  db = await createDatabase();
  await upsertActivities(fakeSupabase(db, { role: "service_role", userId: null }), loadSeedActivities());
  sam = await signUp(db, "sam@mit.edu");
  const rows = await db.query<{ id: string; title: string }>("select id, title from public.activities");
  for (const r of rows.rows) ids.set(r.title, r.id);

  const art = candidate("Harvard Art Museums", "Harvard Art Museums");
  const trident = candidate("Trident Booksellers & Cafe", "Trident Booksellers & Cafe");
  const bow = candidate("Bow Market", "Bow Market");
  const auburn = candidate("Mount Auburn Cemetery walk", "Mount Auburn Cemetery");
  const fresh = candidate("Fresh Pond loop walk", "Fresh Pond Reservation");
  const brattle = candidate("A film at the Brattle Theatre", "Brattle Theatre");
  for (const c of [art, trident, bow, auburn, fresh, brattle]) expect(c.id, c.title).toBeTruthy();
  fake.picksFor.set("art", picks(art, trident, bow));
  // The walk search returns the museum again; it gets one card.
  fake.picksFor.set("a walk", picks(auburn, fresh, art));
  fake.picksFor.set("a film", picks(brattle));
  fake.setReply(
    "Start with the Harvard Art Museums at 1, then walk over to Mount Auburn Cemetery while it is light, and end with a film at the Brattle.",
  );
});

describe("a turn that searched more than once", () => {
  it("shows, logs and saves only the three picks the reply names", async () => {
    const events: TurnEvent[] = [];
    await runTurn({
      db: fakeSupabase(db, { role: "authenticated", userId: sam }),
      userId: sam,
      text: "Saturday: art in Cambridge, then a walk, then a film?",
      emit: (e) => events.push(e),
    });

    const shown = ["Harvard Art Museums", "Mount Auburn Cemetery walk", "A film at the Brattle Theatre"];
    const pickEvents = events.flatMap((e, i) =>
      e.type === "cards" ? e.cards.flatMap((c) => (c.type === "pick" ? [{ title: c.title, at: i }] : [])) : [],
    );
    expect(pickEvents.map((p) => p.title)).toEqual(shown);
    // After the reply's text, since the reply decides which to show.
    const lastText = events.map((e) => e.type).lastIndexOf("text");
    expect(pickEvents.every((p) => p.at > lastText)).toBe(true);

    const message = await db.query<{ id: string }>("select id from public.messages where user_id = $1 and role = 'user'", [sam]);
    const impressions = await db.query<{ activity_id: string; source_message_id: string }>(
      "select activity_id, source_message_id from public.rec_events where user_id = $1 and event = 'impression'",
      [sam],
    );
    expect(impressions.rows.map((r) => r.activity_id).sort()).toEqual(shown.map((t) => ids.get(t)).sort());
    expect(new Set(impressions.rows.map((r) => r.source_message_id))).toEqual(new Set([message.rows[0].id]));

    const saved = await db.query<{ cards: { type: string; title?: string }[] }>(
      "select cards from public.messages where user_id = $1 and role = 'assistant'",
      [sam],
    );
    expect(saved.rows[0].cards.filter((c) => c.type === "pick").map((c) => c.title)).toEqual(shown);
  });
});
