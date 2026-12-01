import { randomUUID } from "node:crypto";
import type { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";
import { createDatabase, signUp } from "./harness";

/**
 * A sweep over the whole database, read from the catalog so that a new
 * table, view or function is caught the day it is added:
 *   - every table has row-level security and is classified below
 *   - every view applies the reader's own row rules
 *   - every function is pinned, and callable only by the roles that need it
 *   - a visitor who is not signed in can read and change nothing
 *   - another signed-in user can read, change, delete or forge none of
 *     someone's private rows, in any table
 *   - shared rows are read-only to clients, even to their owners
 */

/** Rows only their owner may see, with the column that names the owner. */
const OWNER_ONLY: Record<string, string> = {
  messages: "user_id",
  memory_items: "user_id",
  current_state: "user_id",
  pending_actions: "user_id",
  itineraries: "user_id",
  itinerary_stops: "user_id",
  blocks: "blocker_id",
  reports: "reporter_id",
  rec_events: "user_id",
  memory_feedback: "user_id",
  outing_checkins: "user_id",
  calendar_links: "user_id",
};
/** Rows other signed-in people may read (some only the people in them), written only by the server. */
const SHARED_READ_ONLY: Record<string, string> = {
  activities: "id",
  profiles: "id",
  posts: "author_id",
  memberships: "user_id",
  thread_messages: "user_id",
  dm_threads: "user_a",
  dm_messages: "sender_id",
};
/** Rows no client reads at all. */
const SERVER_ONLY = ["allowed_email_domains"];

/**
 * Every function a signed-in user can call directly through the API, and what
 * keeps it safe. A new one fails the test until it is reviewed and added.
 */
const CLIENT_FUNCTIONS: Record<string, string> = {
  confirm_pending_action: "only the draft's owner, only while it is proposed and unexpired",
  cancel_pending_action: "only the draft's owner",
  candidate_activities: "security invoker: runs under the caller's row rules",
  match_memories: "security invoker, and only the caller's own memories",
  save_itinerary: "security invoker: writes only the caller's own plans",
  is_allowed_email: "says whether an email's domain may sign up; no personal data",
  is_blocked_between: "answers only about pairs the caller is part of (0006)",
  is_member: "memberships are readable by signed-in users anyway",
  mark_dm_read: "only a conversation the caller is in",
  record_outing_checkin: "only members of the plan, after it started, within 7 days",
  pending_checkins: "only the caller's own plans",
};
/** Security-definer functions a visitor may call: only the sign-up check. */
const VISITOR_FUNCTIONS = ["is_allowed_email"];
const SERVER_FUNCTIONS = ["execute_public_action", "send_direct_message"];

let db: PGlite;
let alice: string;
let bob: string;
let carol: string;
let dave: string;
let alicesPlan: string;

type Role = "anon" | "authenticated" | "service_role";
type Attempt =
  | { ok: true; rows: Record<string, unknown>[]; affected: number }
  | { ok: false; code: string; message: string };

/** One statement as one API request would run it: in a transaction, as a role, maybe signed in. */
async function attempt(role: Role, userId: string | null, sql: string, params: unknown[] = []): Promise<Attempt> {
  try {
    const res = await db.transaction(async (tx) => {
      await tx.exec(`set local role ${role}`);
      await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [userId ?? ""]);
      return tx.query<Record<string, unknown>>(sql, params);
    });
    return { ok: true, rows: res.rows, affected: res.affectedRows ?? 0 };
  } catch (err) {
    const e = err as { code?: string; message?: string };
    return { ok: false, code: e.code ?? "", message: e.message ?? String(err) };
  }
}

async function must(role: Role, userId: string | null, sql: string, params: unknown[] = []) {
  const res = await attempt(role, userId, sql, params);
  if (!res.ok) throw new Error(`${sql}: ${res.message}`);
  return res.rows;
}

/** Reading returns no rows, or is refused outright. */
const seesNothing = (r: Attempt) => !r.ok || r.rows.length === 0 || Number(r.rows[0].n) === 0;
/** Writing touches no rows, or is refused outright. */
const changesNothing = (r: Attempt) => !r.ok || r.affected === 0;

const countRows = async (table: string, column: string, value: string) =>
  Number((await db.query<{ n: number }>(`select count(*)::int as n from public.${table} where ${column} = $1`, [value])).rows[0].n);

/** One of the owner's rows as JSON, with a fresh id so only the row rules can stop a copy. */
async function rowOf(table: string, column: string, owner: string): Promise<Record<string, unknown>> {
  const res = await db.query<{ r: Record<string, unknown> }>(
    `select to_jsonb(t) as r from public.${table} t where ${column} = $1 limit 1`,
    [owner],
  );
  const row = res.rows[0]?.r;
  if (!row) throw new Error(`no seeded row in ${table}`);
  return "id" in row && table !== "profiles" ? { ...row, id: randomUUID() } : row;
}

const forge = (role: Role, userId: string | null, table: string, row: Record<string, unknown>) =>
  attempt(role, userId, `insert into public.${table} select * from jsonb_populate_record(null::public.${table}, $1)`, [
    JSON.stringify(row),
  ]);

async function publish(userId: string, type: string, payload: object): Promise<string> {
  const [{ id }] = await must(
    "authenticated",
    userId,
    "insert into public.pending_actions (user_id, type, payload, proposed_by) values ($1, $2, $3, 'user') returning id",
    [userId, type, JSON.stringify(payload)],
  );
  await must("authenticated", userId, "select * from public.confirm_pending_action($1)", [id]);
  const [{ result }] = await must("service_role", null, "select public.execute_public_action($1) as result", [id]);
  return (result as { post_id: string }).post_id;
}

beforeAll(async () => {
  db = await createDatabase();
  alice = await signUp(db, "alice@mit.edu");
  bob = await signUp(db, "bob@mit.edu");
  carol = await signUp(db, "carol@bu.edu");
  dave = await signUp(db, "dave@tufts.edu");

  // A row in every table, mostly Alice's. Seeded directly (as the database owner) except
  // where the public tables require the confirm gate.
  await db.exec(`insert into public.activities (source, external_id, title, is_public_venue)
    values ('seed', 'privileges-test', 'Tea at a public cafe', true)`);
  const [{ id: messageId }] = (
    await db.query<{ id: string }>(
      "insert into public.messages (user_id, role, content) values ($1, 'user', 'my secret worry') returning id",
      [alice],
    )
  ).rows;
  await db.query("insert into public.memory_items (user_id, kind, content, source_message_id) values ($1, 'interest', 'secret hobby', $2)", [alice, messageId]);
  await db.query("insert into public.current_state (user_id, mood, expires_at) values ($1, '{lonely}', now() + interval '6 hours')", [alice]);
  const [{ id: planId }] = (
    await db.query<{ id: string }>("insert into public.itineraries (user_id, title) values ($1, 'secret plan') returning id", [alice])
  ).rows;
  await db.query("insert into public.itinerary_stops (itinerary_id, user_id, seq, title) values ($1, $2, 1, 'first stop')", [planId, alice]);
  await db.query("insert into public.blocks (blocker_id, blocked_id) values ($1, $2)", [alice, dave]);
  await db.query("insert into public.reports (reporter_id, reported_user_id, reason) values ($1, $2, 'made me uneasy')", [alice, dave]);
  await db.query("insert into public.rec_events (user_id, event, ranker_variant) values ($1, 'click', 'mood_profile')", [alice]);
  await db.query("insert into public.memory_feedback (user_id, memory_kind, verdict) values ($1, 'interest', 'confirmed')", [alice]);
  await db.query("insert into public.calendar_links (user_id, refresh_token_encrypted, scope) values ($1, 'ciphertext', 'calendar.events')", [alice]);

  alicesPlan = await publish(alice, "post_plan", {
    body: "Tea and a walk, anyone?",
    starts_at: new Date(Date.now() + 3 * 3_600_000).toISOString(),
    capacity: 4,
  });
  // A proposal that stays proposed.
  await must("authenticated", alice, "insert into public.pending_actions (user_id, type, payload) values ($1, 'post_mood', $2)", [
    alice,
    JSON.stringify({ body: "feeling chatty" }),
  ]);
  await publish(carol, "join_post", { post_id: alicesPlan });
  await db.query("insert into public.thread_messages (post_id, user_id, body) values ($1, $2, 'see you there')", [alicesPlan, carol]);
  await db.query("insert into public.outing_checkins (post_id, user_id, answer) values ($1, $2, 'went')", [alicesPlan, alice]);
  await must("service_role", null, "select public.send_direct_message($1, $2, 'just between us')", [alice, carol]);
});

describe("every table and view", () => {
  it("has row-level security on, and is classified in this test", async () => {
    const tables = (
      await db.query<{ relname: string; relrowsecurity: boolean }>(
        "select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r'",
      )
    ).rows;
    const classified = [...Object.keys(OWNER_ONLY), ...Object.keys(SHARED_READ_ONLY), ...SERVER_ONLY].sort();
    expect(tables.map((t) => t.relname).sort()).toEqual(classified);
    for (const t of tables) expect(t.relrowsecurity, t.relname).toBe(true);
  });

  it("views run with the reader's row rules, not their owner's", async () => {
    const views = (
      await db.query<{ relname: string; reloptions: string[] | null }>(
        "select c.relname, c.reloptions from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind in ('v', 'm')",
      )
    ).rows;
    expect(views.length).toBeGreaterThan(0);
    for (const v of views) expect(v.reloptions ?? [], v.relname).toContain("security_invoker=true");
  });
});

describe("functions", () => {
  const functions = async () =>
    (
      await db.query<{ name: string; definer: boolean; config: string[] | null; trigger: boolean; anon: boolean; signedIn: boolean }>(
        `select p.proname as name, p.prosecdef as definer, p.proconfig as config, p.prorettype = 'trigger'::regtype as trigger,
                has_function_privilege('anon', p.oid, 'execute') as anon,
                has_function_privilege('authenticated', p.oid, 'execute') as "signedIn"
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'`,
      )
    ).rows;

  it("pin their search_path when they run with raised rights", async () => {
    for (const f of (await functions()).filter((f) => f.definer)) {
      expect((f.config ?? []).some((c) => c.startsWith("search_path=")), f.name).toBe(true);
    }
  });

  it("let a visitor who is not signed in call only the sign-up check", async () => {
    const callable = (await functions()).filter((f) => f.anon && !f.trigger && f.definer).map((f) => f.name);
    expect(callable.sort()).toEqual(VISITOR_FUNCTIONS);
  });

  it("keep publishing and sending to the server", async () => {
    const all = await functions();
    for (const name of SERVER_FUNCTIONS) {
      const f = all.find((x) => x.name === name);
      expect(f, name).toBeDefined();
      expect(f!.anon || f!.signedIn, name).toBe(false);
    }
  });

  it("that a signed-in user can call are each reviewed and listed here", async () => {
    const callable = (await functions()).filter((f) => f.signedIn && !f.trigger).map((f) => f.name);
    expect(callable.sort()).toEqual(Object.keys(CLIENT_FUNCTIONS).sort());
  });
});

describe("a visitor who is not signed in", () => {
  const everything = [...Object.keys(OWNER_ONLY), ...Object.keys(SHARED_READ_ONLY), ...SERVER_ONLY, "board_feed", "dm_inbox"];

  it("reads nothing from any table or view", async () => {
    for (const table of everything) {
      expect(seesNothing(await attempt("anon", null, `select count(*)::int as n from public.${table}`)), table).toBe(true);
    }
  });

  it("changes, deletes and adds nothing anywhere", async () => {
    for (const [table, column] of Object.entries({ ...OWNER_ONLY, ...SHARED_READ_ONLY })) {
      expect(changesNothing(await attempt("anon", null, `update public.${table} set ${column} = ${column}`)), table).toBe(true);
      expect(changesNothing(await attempt("anon", null, `delete from public.${table}`)), table).toBe(true);
      const owner = table in OWNER_ONLY ? alice : table === "memberships" || table === "thread_messages" ? carol : alice;
      const ownerColumn = table === "activities" ? "source" : column;
      const row = await rowOf(table, ownerColumn, table === "activities" ? "seed" : table === "dm_threads" ? (alice < carol ? alice : carol) : owner);
      expect((await forge("anon", null, table, row)).ok, table).toBe(false);
    }
  });

  it("cannot confirm, publish or ask about blocks", async () => {
    const [draft] = await must("service_role", null, "select id from public.pending_actions where user_id = $1 and status = 'proposed'", [alice]);
    expect((await attempt("anon", null, "select * from public.confirm_pending_action($1)", [draft.id])).ok).toBe(false);
    expect((await attempt("anon", null, "select public.execute_public_action($1)", [draft.id])).ok).toBe(false);
    expect((await attempt("anon", null, "select public.is_blocked_between($1, $2)", [alice, dave])).ok).toBe(false);
    expect(seesNothing(await attempt("anon", null, "select count(*)::int as n from public.candidate_activities(null, 50)"))).toBe(true);
  });
});

describe("another signed-in user", () => {
  for (const [table, column] of Object.entries(OWNER_ONLY)) {
    it(`cannot read, change, delete or forge someone's rows in ${table}`, async () => {
      const before = await countRows(table, column, alice);
      expect(before, "seeded").toBeGreaterThan(0);

      const read = await attempt("authenticated", bob, `select count(*)::int as n from public.${table} where ${column} = $1`, [alice]);
      expect(seesNothing(read)).toBe(true);
      expect(changesNothing(await attempt("authenticated", bob, `update public.${table} set ${column} = ${column} where ${column} = $1`, [alice]))).toBe(true);
      // Taking the row over is the worst case: it would move it into Bob's view.
      expect(changesNothing(await attempt("authenticated", bob, `update public.${table} set ${column} = $2 where ${column} = $1`, [alice, bob]))).toBe(true);
      expect(changesNothing(await attempt("authenticated", bob, `delete from public.${table} where ${column} = $1`, [alice]))).toBe(true);

      const forged = await forge("authenticated", bob, table, await rowOf(table, column, alice));
      expect(forged.ok).toBe(false);
      if (!forged.ok) expect(forged.code, forged.message).toBe("42501");

      expect(await countRows(table, column, alice)).toBe(before);
    });
  }

  it("cannot read a plan chat or a conversation they are not in", async () => {
    expect(seesNothing(await attempt("authenticated", bob, "select count(*)::int as n from public.thread_messages"))).toBe(true);
    expect(seesNothing(await attempt("authenticated", bob, "select count(*)::int as n from public.dm_messages"))).toBe(true);
    expect(seesNothing(await attempt("authenticated", bob, "select count(*)::int as n from public.dm_threads"))).toBe(true);
    expect(seesNothing(await attempt("authenticated", bob, "select count(*)::int as n from public.dm_inbox"))).toBe(true);
    // The people in them can.
    expect(seesNothing(await attempt("authenticated", carol, "select count(*)::int as n from public.thread_messages"))).toBe(false);
    expect(seesNothing(await attempt("authenticated", carol, "select count(*)::int as n from public.dm_messages"))).toBe(false);
  });
});

describe("shared rows", () => {
  for (const [table, column] of Object.entries(SHARED_READ_ONLY)) {
    it(`in ${table} are read-only to clients, even to the people they belong to`, async () => {
      const owner = table === "memberships" || table === "thread_messages" ? carol : alice;
      const key = table === "activities" ? "source" : column;
      const value = table === "activities" ? "seed" : table === "dm_threads" ? (alice < carol ? alice : carol) : owner;
      const before = await countRows(table, key, value);
      expect(before, "seeded").toBeGreaterThan(0);

      expect(changesNothing(await attempt("authenticated", owner, `update public.${table} set ${key} = ${key} where ${key} = $1`, [value]))).toBe(true);
      expect(changesNothing(await attempt("authenticated", owner, `delete from public.${table} where ${key} = $1`, [value]))).toBe(true);
      const forged = await forge("authenticated", owner, table, await rowOf(table, key, value));
      expect(forged.ok).toBe(false);

      expect(await countRows(table, key, value)).toBe(before);
    });
  }
});

describe("blocks", () => {
  const blocked = async (role: Role, userId: string | null, a: string, b: string) => {
    const res = await attempt(role, userId, "select public.is_blocked_between($1, $2) as b", [a, b]);
    if (!res.ok) throw new Error(res.message);
    return res.rows[0].b;
  };

  it("can be looked up only by the two people involved, and by the server", async () => {
    expect(await blocked("authenticated", alice, alice, dave)).toBe(true);
    expect(await blocked("authenticated", dave, dave, alice)).toBe(true);
    expect(await blocked("service_role", null, alice, dave)).toBe(true);
    // Before 0006 this said true: anyone could find out who had blocked whom.
    expect(await blocked("authenticated", bob, alice, dave)).toBe(false);
    expect(await blocked("authenticated", bob, dave, alice)).toBe(false);
  });

  it("still hide each person's posts from the other", async () => {
    expect(seesNothing(await attempt("authenticated", dave, "select count(*)::int as n from public.posts where author_id = $1", [alice]))).toBe(true);
    expect(seesNothing(await attempt("authenticated", bob, "select count(*)::int as n from public.posts where author_id = $1", [alice]))).toBe(false);
  });
});
