import { describe, expect, it } from "vitest";
import { buildTurnContext } from "@/lib/agent/prompt";
import type { SavedPlan } from "@/lib/types";

const base = { now: new Date("2026-11-21T18:00:00Z"), state: null, memories: [], history: [], drafts: [] };

const plan: SavedPlan = {
  id: "63a5aa3d-6dd9-4e8b-83b2-1a27afa59d76",
  title: "Sunday in Cambridge",
  note: null,
  createdAt: "2026-11-19T03:23:28Z",
  stops: [
    { id: "s1", activityId: "a1", title: "Harvard Art Museums", venueName: null, address: null, area: "Cambridge", lat: null, lng: null, url: null, note: null, startsAt: null },
    { id: "s2", activityId: "a2", title: "A film at the Brattle Theatre", venueName: null, address: null, area: "Harvard Square", lat: null, lng: null, url: null, note: null, startsAt: null },
  ],
};

describe("saved plans in the agent's context", () => {
  it("lists each plan with its id and stops, so the agent can replace one", () => {
    const context = buildTurnContext({ ...base, plans: [plan] });
    expect(context).toContain(
      `- "Sunday in Cambridge" (plan_id ${plan.id}): Harvard Art Museums -> A film at the Brattle Theatre`,
    );
  });

  it("says when there are none, so an undone plan is not assumed to still exist", () => {
    expect(buildTurnContext({ ...base, plans: [] })).toContain("Their saved plans: none right now.");
  });

  it("says nothing about plans when they could not be loaded", () => {
    expect(buildTurnContext({ ...base, plans: undefined })).not.toContain("saved plans");
  });
});

describe("the reply after a turn", () => {
  it("answers a declined request in the app's own words, never a gateway's notice", async () => {
    const { settleReply, REFUSAL_REPLY, LOST_REPLY } = await import("@/lib/agent/run");
    const notice = "This request triggered our content moderation guardrails. If you believe this to be a mistake, please contact parley-support@mit.edu.";
    expect(settleReply(notice, "end_turn")).toBe(REFUSAL_REPLY);
    expect(settleReply(notice, "refusal")).toBe(REFUSAL_REPLY);
    expect(settleReply("", "refusal")).toBe(REFUSAL_REPLY);
    expect(settleReply("  ", "end_turn")).toBe(LOST_REPLY);
    expect(settleReply("Try the Brattle tonight.", "end_turn")).toBe("Try the Brattle tonight.");
  });
});

describe("earlier messages", () => {
  it("dates a message from an earlier day, so its 'tomorrow' is read from that day", async () => {
    const { toHistoryParams } = await import("@/lib/agent/run");
    const msg = (id: string, role: "user" | "assistant", content: string, createdAt: string) => ({ id, role, content, cards: [], createdAt });
    // Thursday 9:30 PM in Boston.
    const now = new Date("2026-12-11T02:30:00Z");
    const params = toHistoryParams(
      [
        msg("1", "user", "anything tmrw after 7?", "2026-12-10T02:30:00Z"), // Wednesday 9:30 PM
        msg("2", "assistant", "The Chinatown walk works tomorrow.", "2026-12-10T02:31:00Z"),
        msg("3", "user", "still on for tonight?", "2026-12-11T02:00:00Z"), // Thursday
      ],
      now,
    );
    expect(params).toEqual([
      { role: "user", content: "[sent Wed, Dec 9, 9:30 PM] anything tmrw after 7?" },
      { role: "assistant", content: "The Chinatown walk works tomorrow." },
      { role: "user", content: "still on for tonight?" },
    ]);
  });
});
