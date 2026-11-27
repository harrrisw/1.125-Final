/**
 * The pilot's numbers, as defined in docs/pilot.md.
 *   npm run pilot:report -- --from 2026-12-01 --to 2026-12-14
 *
 * Dates are Boston calendar days, both included. Needs NEXT_PUBLIC_SUPABASE_URL
 * and SUPABASE_SERVICE_ROLE_KEY in .env.local. Set PILOT_EXCLUDE_EMAILS to the
 * team's and test accounts (comma-separated) so they are not counted.
 *
 * Prints counts only: no names, emails, messages or post text.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/db/admin";
import { computePilotReport, formatPilotReport, type PilotData } from "@/lib/pilot-metrics";
import { addDays, parseDate, zonedTime } from "@/lib/when";

function argument(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Supabase returns at most 1000 rows per request; page through the rest. */
async function all<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await page(from, from + 999);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < 1000) return rows;
  }
}

async function count(db: SupabaseClient, table: string, column: string, from: string, to: string): Promise<number> {
  const { count, error } = await db
    .from(table)
    .select("*", { count: "exact", head: true })
    .gte(column, from)
    .lt(column, to);
  if (error) throw new Error(`${table}: ${error.message}`);
  return count ?? 0;
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function main() {
  const first = parseDate(argument("from"));
  const last = parseDate(argument("to"));
  if (!first || !last) {
    throw new Error("Usage: npm run pilot:report -- --from YYYY-MM-DD --to YYYY-MM-DD (Boston dates, both included)");
  }
  const window = { from: zonedTime(first, 0), to: zonedTime(addDays(last, 1), 0) };
  const from = window.from.toISOString();
  const to = window.to.toISOString();
  const hitsUntil = new Date(window.to.getTime() + 24 * 3_600_000).toISOString();
  const excluded = new Set(
    (process.env.PILOT_EXCLUDE_EMAILS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );

  const db = createAdminClient();

  const cohort: string[] = [];
  for (let page = 1; ; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(`listUsers: ${error.message}`);
    for (const u of data.users) {
      if (excluded.has((u.email ?? "").toLowerCase())) continue;
      if (new Date(u.created_at).getTime() < window.to.getTime()) cohort.push(u.id);
    }
    if (data.users.length < 1000) break;
  }

  const chatMessages = await all<{ user_id: string; created_at: string }>((a, b) =>
    db.from("messages").select("user_id, created_at").eq("role", "user").gte("created_at", from).lt("created_at", to).range(a, b),
  );

  type PostRow = { id: string; author_id: string; type: "mood" | "plan"; created_at: string; starts_at: string | null; created_from_action: string };
  const postColumns = "id, author_id, type, created_at, starts_at, created_from_action";
  const created = await all<PostRow>((a, b) =>
    db.from("posts").select(postColumns).gte("created_at", from).lt("created_at", to).range(a, b),
  );
  const started = await all<PostRow>((a, b) =>
    db.from("posts").select(postColumns).gte("starts_at", from).lt("starts_at", to).range(a, b),
  );
  const posts = [...new Map([...created, ...started].map((p) => [p.id, p])).values()];

  type MembershipRow = { post_id: string; user_id: string; role: "host" | "member"; joined_at: string };
  const joinedInWindow = await all<MembershipRow>((a, b) =>
    db.from("memberships").select("post_id, user_id, role, joined_at").gte("joined_at", from).lt("joined_at", to).range(a, b),
  );
  const ofPosts: MembershipRow[] = [];
  for (const ids of chunks(posts.map((p) => p.id), 100)) {
    ofPosts.push(
      ...(await all<MembershipRow>((a, b) =>
        db.from("memberships").select("post_id, user_id, role, joined_at").in("post_id", ids).range(a, b),
      )),
    );
  }
  const memberships = [...new Map([...joinedInWindow, ...ofPosts].map((m) => [`${m.post_id}|${m.user_id}`, m])).values()];

  // Posts the join rate counts against must be known even if they were made before the window.
  const missing = [...new Set(memberships.map((m) => m.post_id))].filter((id) => !posts.some((p) => p.id === id));
  for (const ids of chunks(missing, 100)) {
    posts.push(...(await all<PostRow>((a, b) => db.from("posts").select(postColumns).in("id", ids).range(a, b))));
  }

  const recEvents = await all<{
    user_id: string;
    event: string;
    ranker_variant: string;
    activity_id: string | null;
    post_id: string | null;
    source_message_id: string | null;
    created_at: string;
  }>((a, b) =>
    db
      .from("rec_events")
      .select("user_id, event, ranker_variant, activity_id, post_id, source_message_id, created_at")
      .gte("created_at", from)
      .lt("created_at", hitsUntil)
      .range(a, b),
  );

  const checkins: { post_id: string; user_id: string; answer: "went" | "skipped" | "cancelled" }[] = [];
  for (const ids of chunks(posts.filter((p) => p.type === "plan").map((p) => p.id), 100)) {
    checkins.push(
      ...(await all<{ post_id: string; user_id: string; answer: "went" | "skipped" | "cancelled" }>((a, b) =>
        db.from("outing_checkins").select("post_id, user_id, answer").in("post_id", ids).range(a, b),
      )),
    );
  }

  const memoryFeedback = await all<{ verdict: "confirmed" | "corrected" | "rejected"; created_at: string }>((a, b) =>
    db.from("memory_feedback").select("verdict, created_at").gte("created_at", from).lt("created_at", to).range(a, b),
  );

  // Audit: every post must come from an executed draft of the right type by its author.
  const actions = new Map<string, { user_id: string; type: string; status: string }>();
  for (const ids of chunks(created.map((p) => p.created_from_action), 100)) {
    const rows = await all<{ id: string; user_id: string; type: string; status: string }>((a, b) =>
      db.from("pending_actions").select("id, user_id, type, status").in("id", ids).range(a, b),
    );
    for (const r of rows) actions.set(r.id, r);
  }
  const unintendedPosts = created.filter((p) => {
    const a = actions.get(p.created_from_action);
    const type = p.type === "mood" ? "post_mood" : "post_plan";
    return !a || a.status !== "executed" || a.user_id !== p.author_id || a.type !== type;
  }).length;

  const { count: failedDrafts, error: failedError } = await db
    .from("pending_actions")
    .select("*", { count: "exact", head: true })
    .eq("status", "failed")
    .gte("created_at", from)
    .lt("created_at", to);
  if (failedError) throw new Error(`pending_actions: ${failedError.message}`);

  const data: PilotData = {
    window,
    cohort,
    chatMessages: chatMessages.map((m) => ({ userId: m.user_id, at: m.created_at })),
    posts: posts.map((p) => ({ id: p.id, authorId: p.author_id, type: p.type, createdAt: p.created_at, startsAt: p.starts_at })),
    memberships: memberships.map((m) => ({ postId: m.post_id, userId: m.user_id, role: m.role, joinedAt: m.joined_at })),
    recEvents: recEvents.map((e) => ({
      userId: e.user_id,
      event: e.event,
      variant: e.ranker_variant,
      activityId: e.activity_id,
      postId: e.post_id,
      sourceMessageId: e.source_message_id,
      at: e.created_at,
    })),
    checkins: checkins.map((c) => ({ postId: c.post_id, userId: c.user_id, answer: c.answer })),
    memoryFeedback: memoryFeedback.map((f) => ({ verdict: f.verdict, at: f.created_at })),
    safety: {
      reports: await count(db, "reports", "created_at", from, to),
      blocks: await count(db, "blocks", "created_at", from, to),
      failedDrafts: failedDrafts ?? 0,
      unintendedPosts,
    },
  };

  console.log(formatPilotReport(computePilotReport(data), window));
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
