import { randomUUID } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase, fakeSupabase, signUp } from "./harness";

/**
 * The confirm gate and the privacy rules, exercised through the app's real
 * endpoints by separate signed-in accounts, with the real migrations doing the
 * enforcing. Only three things are replaced: who is signed in, the admin
 * client (pointed at the same database), and the moderation call.
 *
 * Covers: someone else's drafts, stale or repeated confirmations, blocked
 * users, failures while publishing, and reading another account's rows.
 */

const env = vi.hoisted(() => ({
  session: null as null | { user: { id: string }; db: unknown },
  admin: null as unknown,
}));

vi.mock("@/lib/auth", () => ({
  requireSession: async () =>
    env.session ?? Response.json({ error: "Sign in first." }, { status: 401 }),
}));
vi.mock("@/lib/db/admin", () => ({ createAdminClient: () => env.admin }));
vi.mock("@/lib/safety/moderation", () => ({
  moderatePublicText: vi.fn(),
  moderateDirectMessage: vi.fn(),
}));

import { POST as cancelRoute } from "@/app/api/actions/[id]/cancel/route";
import { POST as confirmRoute } from "@/app/api/actions/[id]/confirm/route";
import { GET as expireRoute } from "@/app/api/cron/expire/route";
import { POST as blockRoute } from "@/app/api/people/[id]/block/route";
import { POST as joinRoute } from "@/app/api/posts/[id]/join/route";
import { POST as postRoute } from "@/app/api/posts/route";
import { STUCK_REASON } from "@/lib/cron";
import type { ActionType } from "@/lib/gate/actions";
import { proposeAction } from "@/lib/gate/propose";
import { moderatePublicText } from "@/lib/safety/moderation";

let db: PGlite;
let admin: SupabaseClient;
let alice: string;
let bob: string;
let carol: string;
let dave: string;
/** Flip on to make every admin call fail like a dropped connection. */
let adminOffline = false;
const savedCronSecret = process.env.CRON_SECRET;
const moderation = vi.mocked(moderatePublicText);

beforeAll(async () => {
  db = await createDatabase();
  admin = fakeSupabase(db, { role: "service_role", userId: null, offline: () => adminOffline });
  env.admin = admin;
  alice = await signUp(db, "alice@mit.edu");
  bob = await signUp(db, "bob@mit.edu");
  carol = await signUp(db, "carol@mit.edu");
  dave = await signUp(db, "dave@mit.edu");
  process.env.CRON_SECRET = "test-cron-secret";
});

afterAll(() => {
  if (savedCronSecret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = savedCronSecret;
});

beforeEach(() => {
  moderation.mockReset();
  moderation.mockResolvedValue({ allowed: true });
  adminOffline = false;
  // The server logs the failures these tests cause on purpose.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

// --- calling the endpoints as someone -----------------------------------------

const sessionDb = (userId: string) => fakeSupabase(db, { role: "authenticated", userId });

function signIn(userId: string | null) {
  env.session = userId ? { user: { id: userId }, db: sessionDb(userId) } : null;
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) }) as never;

function request(path: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Request(`http://localhost${path}`, {
    method: body === undefined && path.startsWith("/api/cron") ? "GET" : "POST",
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function reply(res: Response) {
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function confirmAs(userId: string | null, actionId: string) {
  signIn(userId);
  return reply(await confirmRoute(request(`/api/actions/${actionId}/confirm`), ctx(actionId)));
}

async function cancelAs(userId: string | null, actionId: string) {
  signIn(userId);
  return reply(await cancelRoute(request(`/api/actions/${actionId}/cancel`), ctx(actionId)));
}

async function postAs(userId: string | null, body: unknown) {
  signIn(userId);
  return reply(await postRoute(request("/api/posts", body)));
}

async function joinAs(userId: string | null, postId: string) {
  signIn(userId);
  return reply(await joinRoute(request(`/api/posts/${postId}/join`), ctx(postId)));
}

async function blockAs(userId: string, them: string) {
  signIn(userId);
  return reply(await blockRoute(request(`/api/people/${them}/block`), ctx(them)));
}

async function runExpiryJob() {
  return reply(
    await expireRoute(
      request("/api/cron/expire", undefined, { authorization: "Bearer test-cron-secret" }),
    ),
  );
}

/** A draft written the way the companion writes one: as the user, via proposeAction. */
async function draft(userId: string, type: ActionType, payload: object): Promise<string> {
  return (await proposeAction(sessionDb(userId), { userId, type, payload })).id;
}

const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

async function postPlan(userId: string, extra: object = {}): Promise<string> {
  const res = await postAs(userId, {
    type: "post_plan",
    payload: { body: "Brattle double feature, anyone?", starts_at: inHours(3), ...extra },
  });
  expect(res).toMatchObject({ status: 200, body: { ok: true } });
  return res.body.postId as string;
}

// --- reading the outcome directly, as the database owner ------------------------

async function actionState(actionId: string) {
  const res = await db.query<{ status: string; result: { reason?: string } | null }>(
    "select status, result from public.pending_actions where id = $1",
    [actionId],
  );
  return res.rows[0];
}

async function latestDraft(userId: string): Promise<string> {
  const res = await db.query<{ id: string }>(
    "select id from public.pending_actions where user_id = $1 order by created_at desc limit 1",
    [userId],
  );
  return res.rows[0].id;
}

async function countDrafts(userId: string): Promise<number> {
  const res = await db.query<{ n: number }>(
    "select count(*)::int as n from public.pending_actions where user_id = $1",
    [userId],
  );
  return res.rows[0].n;
}

async function postsFrom(actionId: string): Promise<number> {
  const res = await db.query<{ n: number }>(
    "select count(*)::int as n from public.posts where created_from_action = $1",
    [actionId],
  );
  return res.rows[0].n;
}

async function membersOf(postId: string) {
  const res = await db.query<{ user_id: string; role: string }>(
    "select user_id, role from public.memberships where post_id = $1 order by role, user_id",
    [postId],
  );
  return res.rows;
}

async function joinEvents(userId: string, postId: string): Promise<number> {
  const res = await db.query<{ n: number }>(
    "select count(*)::int as n from public.rec_events where user_id = $1 and post_id = $2 and event = 'join'",
    [userId, postId],
  );
  return res.rows[0].n;
}

async function boardFor(userId: string): Promise<string[]> {
  const { data, error } = await sessionDb(userId).from("board_feed").select("id");
  expect(error).toBeNull();
  return (data as { id: string }[]).map((r) => r.id);
}

const mood = (body = "Anyone up for a walk along the Charles?") => ({ body });

// --- the tests ------------------------------------------------------------------

describe("someone else's draft", () => {
  it("cannot be confirmed by another account, and stays the owner's to confirm", async () => {
    const id = await draft(alice, "post_mood", mood());

    const asBob = await confirmAs(bob, id);
    expect(asBob).toEqual({
      status: 409,
      body: { ok: false, reason: "This draft has expired or was already handled." },
    });
    expect((await actionState(id)).status).toBe("proposed");
    expect(await postsFrom(id)).toBe(0);

    expect((await confirmAs(alice, id)).status).toBe(200);
    expect(await postsFrom(id)).toBe(1);
  });

  it("cannot be cancelled by another account", async () => {
    const id = await draft(alice, "post_mood", mood());
    expect((await cancelAs(bob, id)).status).toBe(409);
    expect((await actionState(id)).status).toBe("proposed");
  });

  it("needs a signed-in session and a well-formed id", async () => {
    const id = await draft(alice, "post_mood", mood());
    expect((await confirmAs(null, id)).status).toBe(401);
    expect((await cancelAs(null, id)).status).toBe(401);
    expect((await postAs(null, { type: "post_mood", payload: mood() })).status).toBe(401);
    expect((await joinAs(null, randomUUID())).status).toBe(401);
    expect((await confirmAs(alice, "not-a-draft-id")).status).toBe(400);
    expect((await actionState(id)).status).toBe("proposed");
  });
});

describe("stale or repeated confirmations", () => {
  it("publishes once when the same draft is confirmed twice", async () => {
    const id = await draft(alice, "post_mood", mood());
    expect((await confirmAs(alice, id)).status).toBe(200);
    expect(await confirmAs(alice, id)).toEqual({
      status: 409,
      body: { ok: false, reason: "This draft has expired or was already handled." },
    });
    expect(await postsFrom(id)).toBe(1);
  });

  it("publishes once when Confirm is tapped twice at the same moment", async () => {
    const id = await draft(alice, "post_mood", mood());
    const results = await Promise.all([confirmAs(alice, id), confirmAs(alice, id)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await postsFrom(id)).toBe(1);
  });

  it("will not confirm a cancelled draft, or cancel one already published", async () => {
    const cancelled = await draft(alice, "post_mood", mood());
    expect((await cancelAs(alice, cancelled)).status).toBe(200);
    expect((await confirmAs(alice, cancelled)).status).toBe(409);
    expect((await actionState(cancelled)).status).toBe("cancelled");
    expect(await postsFrom(cancelled)).toBe(0);

    const published = await draft(alice, "post_mood", mood());
    expect((await confirmAs(alice, published)).status).toBe(200);
    expect((await cancelAs(alice, published)).status).toBe(409);
    expect((await actionState(published)).status).toBe("executed");
    expect(await postsFrom(published)).toBe(1);
  });

  it("will not confirm an expired draft, and the daily job closes it", async () => {
    const id = await draft(alice, "post_mood", mood());
    await db.query(
      "update public.pending_actions set expires_at = now() - interval '1 minute' where id = $1",
      [id],
    );
    expect((await confirmAs(alice, id)).status).toBe(409);
    expect(await postsFrom(id)).toBe(0);

    expect((await runExpiryJob()).body.ok).toBe(true);
    expect((await actionState(id)).status).toBe("expired");
  });

  it("does not publish a plan whose start time passed before Confirm was tapped", async () => {
    // Drafted in chat for "in 30 minutes", confirmed an hour later.
    const id = await draft(alice, "post_plan", { body: "Coffee at Tatte?", starts_at: inHours(-0.5) });
    expect(await confirmAs(alice, id)).toEqual({
      status: 409,
      body: { ok: false, reason: "That time has already passed." },
    });
    expect(await actionState(id)).toEqual({
      status: "failed",
      result: { reason: "That time has already passed." },
    });
    expect(await postsFrom(id)).toBe(0);
  });

  it("refuses a past start time on the board form without leaving a draft behind", async () => {
    const before = await countDrafts(alice);
    const res = await postAs(alice, {
      type: "post_plan",
      payload: { body: "Coffee at Tatte?", starts_at: inHours(-2) },
    });
    expect(res).toEqual({ status: 400, body: { ok: false, reason: "That time has already passed." } });
    expect(await countDrafts(alice)).toBe(before);
  });

  it("refuses a join confirmed after the plan has closed", async () => {
    const postId = await postPlan(alice);
    const id = await draft(bob, "join_post", { post_id: postId });
    await db.query(
      "update public.posts set expires_at = now() - interval '1 minute' where id = $1",
      [postId],
    );

    expect(await confirmAs(bob, id)).toEqual({
      status: 409,
      body: { ok: false, reason: "This post is no longer open." },
    });
    expect((await actionState(id)).status).toBe("failed");
    expect(await membersOf(postId)).toEqual([{ user_id: alice, role: "host" }]);
  });

  it("counts a join once, and never counts joining your own plan", async () => {
    const postId = await postPlan(alice);

    expect((await joinAs(bob, postId)).status).toBe(200);
    expect((await joinAs(bob, postId)).status).toBe(200);
    expect(await joinEvents(bob, postId)).toBe(1);

    expect((await joinAs(alice, postId)).status).toBe(200);
    expect(await joinEvents(alice, postId)).toBe(0);

    expect(await membersOf(postId)).toEqual([
      { user_id: alice, role: "host" },
      { user_id: bob, role: "member" },
    ]);
  });

  it("turns away the extra person once a plan is full", async () => {
    const postId = await postPlan(alice, { capacity: 2 });
    expect((await joinAs(bob, postId)).status).toBe(200);
    expect(await joinAs(carol, postId)).toEqual({
      status: 409,
      body: { ok: false, reason: "This plan is full." },
    });
    expect(await membersOf(postId)).toHaveLength(2);
    expect(await joinEvents(carol, postId)).toBe(0);
  });
});

describe("blocked users", () => {
  it("refuses a join that was drafted before the host blocked you", async () => {
    const postId = await postPlan(alice);
    const id = await draft(dave, "join_post", { post_id: postId });
    expect((await blockAs(alice, dave)).status).toBe(200);

    expect(await confirmAs(dave, id)).toEqual({
      status: 409,
      body: { ok: false, reason: "This post is not available." },
    });
    expect(await membersOf(postId)).toEqual([{ user_id: alice, role: "host" }]);
  });

  it("refuses joins from either side, and hides each other's plans", async () => {
    // Alice blocked Dave in the test above; the block works both ways.
    const alicesPlan = await postPlan(alice);
    const davesPlan = await postPlan(dave);

    expect((await joinAs(dave, alicesPlan)).status).toBe(409);
    expect((await joinAs(alice, davesPlan)).status).toBe(409);
    expect(await boardFor(dave)).not.toContain(alicesPlan);
    expect(await boardFor(alice)).not.toContain(davesPlan);
    // Someone uninvolved still sees both.
    expect(await boardFor(carol)).toEqual(expect.arrayContaining([alicesPlan, davesPlan]));
  });
});

describe("failures while publishing", () => {
  it("posts nothing when moderation turns the text down", async () => {
    const reason = "Keep phone numbers and emails out of public posts.";
    moderation.mockResolvedValueOnce({ allowed: false, reason });

    expect(await postAs(alice, { type: "post_mood", payload: mood("Text me at 617-555-0100") })).toEqual({
      status: 409,
      body: { ok: false, reason },
    });
    const id = await latestDraft(alice);
    expect(await actionState(id)).toEqual({ status: "failed", result: { reason } });
    expect(await postsFrom(id)).toBe(0);
  });

  it("posts nothing, and closes the draft, when the check itself crashes", async () => {
    moderation.mockRejectedValueOnce(new Error("socket hang up"));
    const id = await draft(alice, "post_mood", mood());

    await expect(confirmAs(alice, id)).rejects.toThrow("socket hang up");
    expect(await actionState(id)).toEqual({
      status: "failed",
      result: { reason: "Unexpected error while carrying this out." },
    });
    expect(await postsFrom(id)).toBe(0);
  });

  it("leaves no half-made plan when the database rejects it", async () => {
    // The place the plan points at no longer exists, so the insert fails partway.
    const id = await draft(alice, "post_plan", {
      body: "Meet at the museum?",
      starts_at: inHours(3),
      activity_id: randomUUID(),
    });

    expect(await confirmAs(alice, id)).toEqual({
      status: 409,
      body: { ok: false, reason: "That did not go through. Try again." },
    });
    expect((await actionState(id)).status).toBe("failed");
    expect(await postsFrom(id)).toBe(0);
    const memberships = await db.query(
      "select 1 from public.memberships where created_from_action = $1",
      [id],
    );
    expect(memberships.rows).toHaveLength(0);
  });

  it("closes a draft cut off between Confirm and publishing, and never publishes it later", async () => {
    const id = await draft(alice, "post_mood", mood());
    // Confirm goes through, then the server loses its database connection.
    moderation.mockImplementationOnce(async () => {
      adminOffline = true;
      return { allowed: true };
    });

    expect(await confirmAs(alice, id)).toEqual({
      status: 409,
      body: { ok: false, reason: "That did not go through. Try again." },
    });
    adminOffline = false;
    expect((await actionState(id)).status).toBe("confirmed");
    expect(await postsFrom(id)).toBe(0);

    // A fresh one is left alone: it could still be going through.
    await runExpiryJob();
    expect((await actionState(id)).status).toBe("confirmed");

    await db.query(
      "update public.pending_actions set confirmed_at = now() - interval '20 minutes' where id = $1",
      [id],
    );
    const job = await runExpiryJob();
    expect(job.body).toMatchObject({ ok: true, interruptedDrafts: 1 });
    expect(await actionState(id)).toEqual({ status: "failed", result: { reason: STUCK_REASON } });

    const late = await admin.rpc("execute_public_action", { p_action_id: id });
    expect(late.error).not.toBeNull();
    expect(await postsFrom(id)).toBe(0);
  });
});

describe("another account's private rows", () => {
  const PRIVATE_TABLES: Record<string, string> = {
    messages: "user_id",
    memory_items: "user_id",
    current_state: "user_id",
    pending_actions: "user_id",
    calendar_links: "user_id",
    rec_events: "user_id",
    memory_feedback: "user_id",
    itineraries: "user_id",
    itinerary_stops: "user_id",
    blocks: "blocker_id",
    reports: "reporter_id",
  };

  it("are invisible in every private table", async () => {
    // From the runs above, Alice has drafts, telemetry and a block on record.
    for (const table of ["pending_actions", "rec_events", "blocks"]) {
      const owned = await db.query<{ n: number }>(
        `select count(*)::int as n from public.${table} where ${PRIVATE_TABLES[table]} = $1`,
        [alice],
      );
      expect(owned.rows[0].n, table).toBeGreaterThan(0);
    }

    for (const [table, owner] of Object.entries(PRIVATE_TABLES)) {
      const { data, error } = await sessionDb(bob).from(table).select(owner).eq(owner, alice);
      expect(error, table).toBeNull();
      expect(data, table).toEqual([]);
    }
  });

  it("are invisible to Dave even though Alice blocked him", async () => {
    // Being blocked must not reveal who blocked you.
    const { data } = await sessionDb(dave).from("blocks").select("blocker_id").eq("blocked_id", dave);
    expect(data).toEqual([]);
  });
});
