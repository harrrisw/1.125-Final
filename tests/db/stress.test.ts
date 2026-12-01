import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { PGlite } from "@electric-sql/pglite";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase, fakeSupabase, signUp } from "./harness";

/**
 * Stress tests through every API route, found by walking src/app/api, so a
 * new endpoint is covered the day it is added. Each one is called the way a
 * hostile or broken client would: signed out, with malformed or oversized
 * bodies, NUL bytes, SQL and markup, extra fields, bad ids and other people's
 * ids. Then concurrency (many joins, confirms and answers at once) and floods.
 *
 * What must hold: a clear 4xx (never a 5xx or a crash), nothing internal in
 * the response, and nobody else's data changed. PGlite runs one statement at
 * a time, so the concurrency here is the app's own interleaving between
 * awaits; the database's locking was checked against the live project.
 */

const env = vi.hoisted(() => ({
  session: null as null | { user: { id: string }; db: unknown },
  admin: null as unknown,
}));

vi.mock("@/lib/auth", () => ({
  requireSession: async () => env.session ?? Response.json({ error: "Sign in first." }, { status: 401 }),
}));
vi.mock("@/lib/db/admin", () => ({ createAdminClient: () => env.admin }));
vi.mock("@/lib/safety/moderation", () => ({
  moderatePublicText: vi.fn(async () => ({ allowed: true })),
  moderateDirectMessage: vi.fn(async () => ({ allowed: true })),
}));
// The companion itself is exercised by evals/companion; here only what the route does around it.
vi.mock("@/lib/agent/run", async () => {
  const { insertMessage } = await import("@/lib/chat/store");
  return {
    runTurn: vi.fn(async ({ db, userId, text, emit }: { db: SupabaseClient; userId: string; text: string; emit: (e: unknown) => void }) => {
      await insertMessage(db, userId, "user", text);
      emit({ type: "done", messageId: "x" });
    }),
  };
});

const API = fileURLToPath(new URL("../../src/app/api", import.meta.url));
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
type Handler = (request: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
interface Route {
  path: string;
  params: string[];
  methods: { method: (typeof METHODS)[number]; handler: Handler }[];
}

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? routeFiles(join(dir, e.name)) : e.name === "route.ts" ? [join(dir, e.name)] : [],
  );
}

let db: PGlite;
let routes: Route[];
let alice: string;
let bob: string;
let carol: string;
/** Things Alice owns, by the route parameter that names them. */
const owned: Record<string, Record<string, string>> = {};
/** Her conversation's read markers before the fuzzing. */
let readMarkers: unknown;
const savedCronSecret = process.env.CRON_SECRET;

const sessionDb = (userId: string) => fakeSupabase(db, { role: "authenticated", userId });
function signIn(userId: string | null) {
  env.session = userId ? { user: { id: userId }, db: sessionDb(userId) } : null;
}

async function call(route: Route, method: string, params: Record<string, string>, body?: string, headers: Record<string, string> = {}) {
  const handler = route.methods.find((m) => m.method === method)!.handler;
  const path = route.path.replace(/\[(\w+)\]/g, (_, name: string) => encodeURIComponent(params[name] ?? ""));
  const request = new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: method === "GET" ? undefined : body,
  });
  try {
    const res = await handler(request, { params: Promise.resolve(params) });
    return { status: res.status, text: await res.text() };
  } catch (err) {
    // An exception escaping a route handler is a 500 in Next.js.
    return { status: 500, text: `threw: ${err instanceof Error ? err.message : String(err)}` };
  }
}

const one = (path: string) => {
  const route = routes.find((r) => r.path === path);
  if (!route) throw new Error(`no route ${path}`);
  return route;
};

async function count(sql: string, params: unknown[] = []) {
  return Number((await db.query<{ n: number }>(sql, params)).rows[0].n);
}

async function publishPlanAs(userId: string, startsAt: string, capacity = 4) {
  signIn(userId);
  const res = await call(one("/api/posts"), "POST", {}, JSON.stringify({
    type: "post_plan",
    payload: { body: "Board games at the library", starts_at: startsAt, capacity },
  }));
  if (res.status !== 200) throw new Error(`could not publish: ${res.text}`);
  return (JSON.parse(res.text) as { postId: string }).postId;
}

const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

beforeAll(async () => {
  db = await createDatabase();
  env.admin = fakeSupabase(db, { role: "service_role", userId: null });
  alice = await signUp(db, "alice@mit.edu");
  bob = await signUp(db, "bob@mit.edu");
  carol = await signUp(db, "carol@bu.edu");
  process.env.CRON_SECRET = "test-cron-secret-that-is-long-enough";

  routes = [];
  for (const file of routeFiles(API)) {
    const path = `/api/${relative(API, dirname(file)).replace(/\\/g, "/")}`;
    const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    routes.push({
      path,
      params: [...path.matchAll(/\[(\w+)\]/g)].map((m) => m[1]),
      methods: METHODS.filter((m) => typeof mod[m] === "function").map((m) => ({ method: m, handler: mod[m] as Handler })),
    });
  }

  // Alice's things, for the "someone else's id" cases.
  const plan = await publishPlanAs(alice, inHours(3));
  const [{ id: draft }] = (
    await db.query<{ id: string }>(
      "insert into public.pending_actions (user_id, type, payload) values ($1, 'post_mood', '{\"body\":\"hi\"}') returning id",
      [alice],
    )
  ).rows;
  const [{ id: memory }] = (
    await db.query<{ id: string }>("insert into public.memory_items (user_id, kind, content) values ($1, 'interest', 'jazz') returning id", [alice])
  ).rows;
  const [{ id: itinerary }] = (
    await db.query<{ id: string }>("insert into public.itineraries (user_id, title) values ($1, 'Saturday') returning id", [alice])
  ).rows;
  const [{ id: stop }] = (
    await db.query<{ id: string }>(
      "insert into public.itinerary_stops (itinerary_id, user_id, seq, title) values ($1, $2, 1, 'Tea') returning id",
      [itinerary, alice],
    )
  ).rows;
  await db.query("select public.send_direct_message($1, $2, 'hello carol')", [alice, carol]);
  const [{ id: thread }] = (await db.query<{ id: string }>("select id from public.dm_threads limit 1")).rows;
  readMarkers = (await db.query("select user_a_read_at, user_b_read_at from public.dm_threads where id = $1", [thread])).rows[0];
  Object.assign(owned, {
    "/api/actions/[id]/cancel": { id: draft },
    "/api/actions/[id]/confirm": { id: draft },
    "/api/itineraries/[id]": { id: itinerary },
    "/api/itineraries/[id]/stops/[stopId]": { id: itinerary, stopId: stop },
    "/api/memory/[id]": { id: memory },
    "/api/messages/[id]/read": { id: thread },
    "/api/people/[id]/block": { id: alice },
    "/api/people/[id]/report": { id: alice },
    "/api/posts/[id]/checkin": { id: plan },
    "/api/posts/[id]/join": { id: plan },
    "/api/posts/[id]/messages": { id: plan },
  });
});

afterAll(() => {
  if (savedCronSecret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = savedCronSecret;
});

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

const isCron = (r: Route) => r.path.startsWith("/api/cron/");
// Text that should never reach a client: database errors, stack traces, file paths.
const LEAK = /violates|relation "|syntax error|PGRST|invalid input syntax|duplicate key|\bat \S+ \(|node_modules|\\src\\|\/src\/|threw:/i;

const BODIES: [string, string | undefined][] = [
  ["no body", undefined],
  ["not JSON", "{not json"],
  ["null", "null"],
  ["an array", "[1,2,3]"],
  ["a bare string", '"hello"'],
  ["an empty object", "{}"],
  [
    "wrong types",
    JSON.stringify({ text: 42, body: ["x"], answer: { went: true }, type: 7, payload: "x", content: null, confirm: "yes", event: 1, display_name: false, to: 5, reason: [] }),
  ],
  ["prototype pollution", '{"__proto__":{"admin":true},"constructor":{"prototype":{"admin":true}},"type":"post_mood"}'],
  ["deep nesting", `${"[".repeat(5000)}${"]".repeat(5000)}`],
  [
    "huge strings",
    JSON.stringify({ text: "x".repeat(300_000), body: "x".repeat(300_000), reason: "x".repeat(300_000), content: "x".repeat(300_000), display_name: "x".repeat(300_000) }),
  ],
  [
    "NUL bytes in valid-looking input",
    JSON.stringify({
      text: "hi\u0000there",
      body: "see you\u0000",
      reason: "made me\u0000uneasy",
      content: "likes\u0000jazz",
      display_name: "Bo\u0000b",
      to: "00000000-0000-4000-8000-000000000001",
      answer: "went",
      event: "click",
      activityId: "00000000-0000-4000-8000-000000000002",
      type: "post_mood",
      payload: { body: "mood\u0000" },
    }),
  ],
  [
    "SQL and markup in valid-looking input",
    JSON.stringify({
      text: "'; drop table posts; --",
      body: "<script>alert(1)</script>",
      reason: "' or 1=1 --",
      content: "${process.env.SUPABASE_SERVICE_ROLE_KEY}",
      display_name: "<img src=x onerror=alert(1)>",
      type: "post_mood",
      payload: { body: "'); delete from posts; --" },
    }),
  ],
];
const PARAMS = ["not-a-uuid", "../../etc/passwd", "' or '1'='1", "00000000-0000-0000-0000-000000000000", "random", "alice's"];

describe("every API route", () => {
  it("was found, with at least one method", () => {
    expect(routes.length).toBeGreaterThanOrEqual(19);
    for (const r of routes) expect(r.methods.length, r.path).toBeGreaterThan(0);
  });

  it("turns away a visitor who is not signed in", async () => {
    signIn(null);
    const failures: string[] = [];
    for (const route of routes) {
      for (const { method } of route.methods) {
        const params = Object.fromEntries(route.params.map((p) => [p, randomUUID()]));
        const res = await call(route, method, params, JSON.stringify({ text: "hi", body: "hi", answer: "went" }));
        if (res.status !== 401) failures.push(`${method} ${route.path}: ${res.status}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("refuses scheduled jobs without the exact secret", async () => {
    const failures: string[] = [];
    for (const route of routes.filter(isCron)) {
      const variants: Record<string, string>[] = [
        {},
        { authorization: "" },
        { authorization: "Bearer" },
        { authorization: "Bearer " },
        { authorization: "Bearer wrong" },
        { authorization: `Bearer ${process.env.CRON_SECRET}x` },
        { authorization: `bearer ${process.env.CRON_SECRET}`.slice(0, -1) },
        { authorization: `Basic ${process.env.CRON_SECRET}` },
        { "x-cron-secret": process.env.CRON_SECRET as string },
      ];
      for (const headers of variants) {
        const res = await call(route, "GET", {}, undefined, headers);
        if (res.status !== 401) failures.push(`${route.path} with ${JSON.stringify(headers)}: ${res.status}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("answers malformed or hostile input with a clear 4xx, never a crash or a leak", { timeout: 120_000 }, async () => {
    signIn(bob);
    const failures: string[] = [];
    const check = async (route: Route, method: string, params: Record<string, string>, label: string, body?: string) => {
      const res = await call(route, method, params, body);
      if (res.status >= 500) failures.push(`${method} ${route.path} [${label}] -> ${res.status} ${res.text.slice(0, 140)}`);
      else if (LEAK.test(res.text)) failures.push(`${method} ${route.path} [${label}] leaks: ${res.text.slice(0, 140)}`);
    };
    for (const route of routes.filter((r) => !isCron(r))) {
      for (const { method } of route.methods) {
        const random = Object.fromEntries(route.params.map((p) => [p, randomUUID()]));
        for (const [label, body] of BODIES) await check(route, method, random, label, body);
        for (const param of route.params.length > 0 ? PARAMS : []) {
          const params = Object.fromEntries(
            route.params.map((p) => [p, param === "random" ? randomUUID() : param === "alice's" ? (owned[route.path]?.[p] ?? randomUUID()) : param]),
          );
          for (const [label, body] of BODIES.filter(([l]) => ["no body", "an empty object", "NUL bytes in valid-looking input", "SQL and markup in valid-looking input"].includes(l))) {
            await check(route, method, params, `${param} id, ${label}`, body);
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it("left everything of Alice's as it was after all that", async () => {
    const o = owned;
    expect(await count("select count(*)::int as n from public.pending_actions where id = $1 and status = 'proposed'", [o["/api/actions/[id]/confirm"].id])).toBe(1);
    expect(await count("select count(*)::int as n from public.memory_items where id = $1 and content = 'jazz'", [o["/api/memory/[id]"].id])).toBe(1);
    expect(await count("select count(*)::int as n from public.itinerary_stops where id = $1", [o["/api/itineraries/[id]/stops/[stopId]"].stopId])).toBe(1);
    expect(await count("select count(*)::int as n from public.itineraries where id = $1", [o["/api/itineraries/[id]"].id])).toBe(1);
    expect((await db.query("select user_a_read_at, user_b_read_at from public.dm_threads where id = $1", [o["/api/messages/[id]/read"].id])).rows[0]).toEqual(readMarkers);
    // Bob joined her plan on the way (joining is allowed), but posted nothing as her.
    expect(await count("select count(*)::int as n from public.posts where author_id = $1", [alice])).toBe(1);
    // The SQL in bodies was stored as text, if at all, and every table is still there.
    expect(await count("select count(*)::int as n from public.posts")).toBeGreaterThan(0);
  });

  it("ignores fields a client should not set", async () => {
    signIn(bob);
    const res = await call(one("/api/posts"), "POST", {}, JSON.stringify({
      type: "post_mood",
      author_id: alice,
      status: "executed",
      proposed_by: "agent",
      payload: { body: "Anyone for coffee?", author_id: alice, status: "removed", created_from_action: randomUUID() },
    }));
    expect(res.status).toBe(200);
    const { postId } = JSON.parse(res.text) as { postId: string };
    const row = (await db.query<{ author_id: string; status: string; proposed_by: string }>(
      "select p.author_id, p.status, a.proposed_by from public.posts p join public.pending_actions a on a.id = p.created_from_action where p.id = $1",
      [postId],
    )).rows[0];
    expect(row).toEqual({ author_id: bob, status: "published", proposed_by: "user" });

    const profile = await call(one("/api/profile"), "PUT", {}, JSON.stringify({ id: alice, user_id: alice, display_name: "Bob B" }));
    expect(profile.status).toBe(200);
    expect((await db.query<{ display_name: string }>("select display_name from public.profiles where id = $1", [alice])).rows[0].display_name).not.toBe("Bob B");
    expect((await db.query<{ display_name: string }>("select display_name from public.profiles where id = $1", [bob])).rows[0].display_name).toBe("Bob B");
  });
});

describe("under load", () => {
  it("fills a plan to its capacity and no further when 25 people join at once", async () => {
    const plan = await publishPlanAs(alice, inHours(5), 4);
    const people = await Promise.all(Array.from({ length: 25 }, (_, i) => signUp(db, `joiner${i}@mit.edu`)));
    const join = one("/api/posts/[id]/join");
    const results = await Promise.all(
      people.map(async (p) => {
        // Each request carries its own session, like separate browsers.
        const session = { user: { id: p }, db: sessionDb(p) };
        env.session = session;
        const handler = join.methods[0].handler;
        try {
          const res = await handler(new Request(`http://localhost/api/posts/${plan}/join`, { method: "POST" }), { params: Promise.resolve({ id: plan }) });
          return res.status;
        } catch {
          return 500;
        }
      }),
    );
    expect(results.filter((s) => s >= 500)).toEqual([]);
    expect(await count("select count(*)::int as n from public.memberships where post_id = $1", [plan])).toBe(4);
    expect(results.filter((s) => s === 200)).toHaveLength(3);
  });

  it("publishes a draft once when it is confirmed 20 times at once", async () => {
    const [{ id }] = (
      await db.query<{ id: string }>(
        "insert into public.pending_actions (user_id, type, payload) values ($1, 'post_mood', '{\"body\":\"Anyone around?\"}') returning id",
        [carol],
      )
    ).rows;
    signIn(carol);
    const confirm = one("/api/actions/[id]/confirm");
    const results = await Promise.all(Array.from({ length: 20 }, () => call(confirm, "POST", { id })));
    expect(results.filter((r) => r.status >= 500)).toEqual([]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await count("select count(*)::int as n from public.posts where created_from_action = $1", [id])).toBe(1);
  });

  it("keeps one answer per person when 10 arrive at once", async () => {
    // A plan that started 4 minutes ago, within the grace period for posting.
    const plan = await publishPlanAs(carol, new Date(Date.now() - 4 * 60_000).toISOString(), 3);
    signIn(bob);
    expect((await call(one("/api/posts/[id]/join"), "POST", { id: plan })).status).toBe(200);
    const checkin = one("/api/posts/[id]/checkin");
    const answers = ["went", "skipped", "cancelled"];
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => call(checkin, "POST", { id: plan }, JSON.stringify({ answer: answers[i % 3] }))));
    expect(results.filter((r) => r.status >= 500)).toEqual([]);
    expect(await count("select count(*)::int as n from public.outing_checkins where post_id = $1 and user_id = $2", [plan, bob])).toBe(1);
  });
});

describe("floods", () => {
  it("cuts off a companion chat flood", async () => {
    const flooder = await signUp(db, "chatty@mit.edu");
    signIn(flooder);
    const chat = one("/api/chat");
    const statuses: number[] = [];
    for (let i = 0; i < 20; i++) statuses.push((await call(chat, "POST", {}, JSON.stringify({ text: `message ${i}` }))).status);
    expect(statuses.filter((s) => s === 200).length).toBeLessThanOrEqual(15);
    expect(statuses.at(-1)).toBe(429);
    expect(statuses.filter((s) => s >= 500)).toEqual([]);
  });

  it("cuts off a plan-chat flood and a direct-message flood", async () => {
    const plan = await publishPlanAs(carol, inHours(6), 10);
    const flooder = await signUp(db, "spammy@mit.edu");
    signIn(flooder);
    expect((await call(one("/api/posts/[id]/join"), "POST", { id: plan })).status).toBe(200);
    const thread: number[] = [];
    for (let i = 0; i < 35; i++) thread.push((await call(one("/api/posts/[id]/messages"), "POST", { id: plan }, JSON.stringify({ body: `spam ${i}` }))).status);
    expect(thread.filter((s) => s === 200).length).toBeLessThanOrEqual(30);
    expect(thread.at(-1)).toBe(429);

    const dms: number[] = [];
    for (let i = 0; i < 35; i++) dms.push((await call(one("/api/messages"), "POST", {}, JSON.stringify({ to: carol, body: `hey ${i}` }))).status);
    expect(dms.filter((s) => s === 200).length).toBeLessThanOrEqual(30);
    expect(dms.at(-1)).toBe(429);
  });

  it("cuts off a flood of posts and of reports", async () => {
    const flooder = await signUp(db, "poster@mit.edu");
    signIn(flooder);
    const posts: number[] = [];
    for (let i = 0; i < 25; i++) posts.push((await call(one("/api/posts"), "POST", {}, JSON.stringify({ type: "post_mood", payload: { body: `mood ${i}` } }))).status);
    expect(posts.filter((s) => s === 200).length).toBeLessThanOrEqual(20);
    expect(posts.at(-1)).toBe(429);

    const reports: number[] = [];
    for (let i = 0; i < 15; i++) reports.push((await call(one("/api/people/[id]/report"), "POST", { id: carol }, JSON.stringify({ reason: `report ${i}` }))).status);
    expect(reports.filter((s) => s === 200).length).toBeLessThanOrEqual(10);
    expect(reports.at(-1)).toBe(429);
  });
});
