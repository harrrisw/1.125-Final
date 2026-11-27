import type { PGlite } from "@electric-sql/pglite";
import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase, fakeSupabase, runMigration, signUp } from "./harness";

/**
 * The pilot's "Did it happen?" check-ins (0005_pilot.sql) and link-tap
 * logging, through the real endpoints as separate signed-in accounts.
 */

const env = vi.hoisted(() => ({
  session: null as null | { user: { id: string }; db: unknown },
}));
vi.mock("@/lib/auth", () => ({
  requireSession: async () =>
    env.session ?? Response.json({ error: "Sign in first." }, { status: 401 }),
}));

import { POST as checkinRoute } from "@/app/api/posts/[id]/checkin/route";
import { POST as tapRoute } from "@/app/api/rec-events/route";
import { pendingCheckins } from "@/lib/pilot";

let db: PGlite;
let admin: SupabaseClient;
let host: string;
let joiner: string;
let outsider: string;

const sessionDb = (userId: string) => fakeSupabase(db, { role: "authenticated", userId });

function signIn(userId: string | null) {
  env.session = userId ? { user: { id: userId }, db: sessionDb(userId) } : null;
}

async function answerAs(userId: string | null, postId: string, answer: unknown) {
  signIn(userId);
  const res = await checkinRoute(
    new Request(`http://localhost/api/posts/${postId}/checkin`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answer }),
    }),
    { params: Promise.resolve({ id: postId }) } as never,
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function tapAs(userId: string | null, body: unknown) {
  signIn(userId);
  const res = await tapRoute(
    new Request("http://localhost/api/rec-events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  return res.status;
}

/** A plan through the real gate: drafted and confirmed by its host, joined by others. */
async function plan(hostId: string, joiners: string[], startsInHours: number): Promise<string> {
  const startsAt = new Date(Date.now() + startsInHours * 3_600_000).toISOString();
  const draft = await sessionDb(hostId)
    .from("pending_actions")
    .insert({ user_id: hostId, type: "post_plan", payload: { body: "Trivia at the pub", starts_at: startsAt } })
    .select("id")
    .single();
  await sessionDb(hostId).rpc("confirm_pending_action", { p_action_id: (draft.data as { id: string }).id });
  const done = await admin.rpc("execute_public_action", { p_action_id: (draft.data as { id: string }).id });
  const postId = (done.data as { post_id: string }).post_id;
  for (const id of joiners) {
    const join = await sessionDb(id)
      .from("pending_actions")
      .insert({ user_id: id, type: "join_post", payload: { post_id: postId } })
      .select("id")
      .single();
    await sessionDb(id).rpc("confirm_pending_action", { p_action_id: (join.data as { id: string }).id });
    await admin.rpc("execute_public_action", { p_action_id: (join.data as { id: string }).id });
  }
  return postId;
}

/** Moves a plan's start time, as if time had passed. */
async function startedHoursAgo(postId: string, hours: number) {
  await db.query(
    "update public.posts set starts_at = now() - make_interval(mins => $2) where id = $1",
    [postId, Math.round(hours * 60)],
  );
}

beforeAll(async () => {
  db = await createDatabase();
  await runMigration(db, "0005_pilot.sql"); // safe to run again
  admin = fakeSupabase(db, { role: "service_role", userId: null });
  host = await signUp(db, "host@mit.edu");
  joiner = await signUp(db, "joiner@mit.edu");
  outsider = await signUp(db, "outsider@mit.edu");
});

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("did it happen?", () => {
  it("is not asked, and cannot be answered, before the plan starts", async () => {
    const postId = await plan(host, [joiner], 2);
    expect(await pendingCheckins(sessionDb(joiner))).toEqual([]);
    expect(await answerAs(joiner, postId, "went")).toEqual({
      status: 409,
      body: { ok: false, reason: "This plan has not started yet." },
    });
  });

  it("is asked of each member an hour after the start, and only of members", async () => {
    const postId = await plan(host, [joiner], 2);
    await startedHoursAgo(postId, 2);

    const asked = await pendingCheckins(sessionDb(joiner));
    expect(asked.map((p) => p.postId)).toContain(postId);
    expect((await pendingCheckins(sessionDb(host))).map((p) => p.postId)).toContain(postId);
    expect((await pendingCheckins(sessionDb(outsider))).map((p) => p.postId)).not.toContain(postId);

    expect(await answerAs(outsider, postId, "went")).toEqual({
      status: 409,
      body: { ok: false, reason: "Only people in this plan can say how it went." },
    });
  });

  it("records one answer per person, lets them change it, and stops asking", async () => {
    const postId = await plan(host, [joiner], 2);
    await startedHoursAgo(postId, 3);

    expect(await answerAs(joiner, postId, "went")).toEqual({ status: 200, body: { ok: true } });
    expect(await answerAs(joiner, postId, "skipped")).toEqual({ status: 200, body: { ok: true } });
    expect((await pendingCheckins(sessionDb(joiner))).map((p) => p.postId)).not.toContain(postId);

    const rows = await db.query<{ answer: string }>(
      "select answer from public.outing_checkins where post_id = $1",
      [postId],
    );
    expect(rows.rows).toEqual([{ answer: "skipped" }]);
  });

  it("keeps each answer private to the person who gave it", async () => {
    const postId = await plan(host, [joiner], 2);
    await startedHoursAgo(postId, 3);
    await answerAs(joiner, postId, "went");

    const own = await sessionDb(joiner).from("outing_checkins").select("answer").eq("post_id", postId);
    const others = await sessionDb(host).from("outing_checkins").select("answer").eq("post_id", postId);
    expect(own.data).toEqual([{ answer: "went" }]);
    expect(others.data).toEqual([]);

    // Writing the table directly is not allowed; only the function writes it.
    const direct = await sessionDb(host)
      .from("outing_checkins")
      .insert({ post_id: postId, user_id: host, answer: "went" });
    expect(direct.error).not.toBeNull();
  });

  it("does not ask about a plan nobody joined, or one from over a week ago", async () => {
    const alone = await plan(host, [], 2);
    await startedHoursAgo(alone, 3);
    expect((await pendingCheckins(sessionDb(host))).map((p) => p.postId)).not.toContain(alone);

    const old = await plan(host, [joiner], 2);
    await startedHoursAgo(old, 8 * 24);
    expect((await pendingCheckins(sessionDb(joiner))).map((p) => p.postId)).not.toContain(old);
    expect((await answerAs(joiner, old, "went")).body.reason).toBe("This plan was too long ago to answer for.");
  });

  it("needs a signed-in person and one of the three answers", async () => {
    const postId = await plan(host, [joiner], 2);
    await startedHoursAgo(postId, 3);
    expect((await answerAs(null, postId, "went")).status).toBe(401);
    expect(await answerAs(joiner, postId, "maybe")).toEqual({
      status: 400,
      body: { ok: false, reason: "Pick one of the answers." },
    });
    expect((await answerAs(joiner, "not-a-plan", "went")).status).toBe(400);
  });
});

describe("taps on a pick's links", () => {
  it("are logged as the person's own clicks, with their ranking version", async () => {
    const activity = await db.query<{ id: string }>(
      "insert into public.activities (source, external_id, title) values ('seed', 'tap-me', 'Tap me') returning id",
    );
    const activityId = activity.rows[0].id;
    process.env.OFFHOURS_RANKER_VARIANT = "no_memory";
    try {
      expect(await tapAs(joiner, { event: "click", activityId })).toBe(204);
    } finally {
      delete process.env.OFFHOURS_RANKER_VARIANT;
    }
    const rows = await db.query<{ user_id: string; event: string; ranker_variant: string }>(
      "select user_id, event, ranker_variant from public.rec_events where activity_id = $1",
      [activityId],
    );
    expect(rows.rows).toEqual([{ user_id: joiner, event: "click", ranker_variant: "no_memory" }]);
  });

  it("need a signed-in person and exactly one thing that was tapped", async () => {
    expect(await tapAs(null, { event: "click", activityId: "3f2b8c1e-5d4a-4b6f-9c0d-1a2b3c4d5e6f" })).toBe(401);
    expect(await tapAs(joiner, { event: "click" })).toBe(400);
    expect(await tapAs(joiner, { event: "join", activityId: "3f2b8c1e-5d4a-4b6f-9c0d-1a2b3c4d5e6f" })).toBe(400);
  });
});
