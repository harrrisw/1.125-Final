import type { SupabaseClient } from "@supabase/supabase-js";
import { judgeOuting, type OutingEvidence, type OutingJudgement } from "@/lib/outing-judge";
import { ruleVerdict, type CheckinAnswer, type OutingVerdict, type PilotData } from "@/lib/pilot-metrics";

/**
 * Gathers the pilot's rows from the database, as docs/pilot.md defines them,
 * and asks the outing judge about each outing. scripts/pilot-report.ts runs
 * these against the live project with the service role; evals/pilot-sim runs
 * the same code against its simulated pilot.
 */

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

/**
 * Every row the report needs, for the given window and pilot accounts. Needs
 * a client that can read everyone's rows (the service role).
 */
export async function loadPilotData(
  db: SupabaseClient,
  window: { from: Date; to: Date },
  cohort: string[],
): Promise<PilotData> {
  const from = window.from.toISOString();
  const to = window.to.toISOString();
  const hitsUntil = new Date(window.to.getTime() + 24 * 3_600_000).toISOString();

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

  const checkins: { post_id: string; user_id: string; answer: CheckinAnswer }[] = [];
  for (const ids of chunks(posts.filter((p) => p.type === "plan").map((p) => p.id), 100)) {
    checkins.push(
      ...(await all<{ post_id: string; user_id: string; answer: CheckinAnswer }>((a, b) =>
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

  return {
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
}

export interface JudgedOuting {
  postId: string;
  /** What the answers alone say. */
  rule: OutingVerdict;
  /** The judge's verdict, or null when it could not be asked. */
  judgement: OutingJudgement | null;
  error: string | null;
}

/** Plans that started in the window and that someone besides the host joined. */
export function outingsOf(data: PilotData): PilotData["posts"] {
  const from = data.window.from.getTime();
  const to = data.window.to.getTime();
  return data.posts.filter((p) => {
    const t = p.startsAt ? new Date(p.startsAt).getTime() : NaN;
    return p.type === "plan" && t >= from && t < to && data.memberships.some((m) => m.postId === p.id && m.role === "member");
  });
}

/** Each outing's record as the judge sees it: answers and plan chat. */
export async function outingEvidence(db: SupabaseClient, data: PilotData): Promise<Map<string, OutingEvidence>> {
  const outings = outingsOf(data);
  const ids = outings.map((p) => p.id);
  const details = new Map<string, { body: string; area: string | null; activity_id: string | null }>();
  const chat: { post_id: string; user_id: string; body: string; created_at: string }[] = [];
  for (const part of chunks(ids, 100)) {
    for (const row of await all<{ id: string; body: string; area: string | null; activity_id: string | null }>((a, b) =>
      db.from("posts").select("id, body, area, activity_id").in("id", part).range(a, b),
    )) details.set(row.id, row);
    chat.push(
      ...(await all<{ post_id: string; user_id: string; body: string; created_at: string }>((a, b) =>
        db.from("thread_messages").select("post_id, user_id, body, created_at").in("post_id", part).order("created_at").range(a, b),
      )),
    );
  }
  const activityIds = [...new Set([...details.values()].map((d) => d.activity_id).filter((x): x is string => !!x))];
  const venues = new Map<string, string>();
  for (const part of chunks(activityIds, 100)) {
    for (const a of await all<{ id: string; title: string; venue_name: string | null }>((x, y) =>
      db.from("activities").select("id, title, venue_name").in("id", part).range(x, y),
    )) venues.set(a.id, a.venue_name ?? a.title);
  }
  const memberIds = [...new Set(data.memberships.filter((m) => ids.includes(m.postId)).map((m) => m.userId))];
  const names = new Map<string, string>();
  for (const part of chunks(memberIds, 100)) {
    for (const p of await all<{ id: string; display_name: string }>((a, b) => db.from("profiles").select("id, display_name").in("id", part).range(a, b))) {
      names.set(p.id, p.display_name);
    }
  }
  const answers = new Map(data.checkins.map((c) => [`${c.postId}|${c.userId}`, c.answer]));

  const out = new Map<string, OutingEvidence>();
  for (const p of outings) {
    const d = details.get(p.id);
    out.set(p.id, {
      plan: { body: d?.body ?? "", place: d?.activity_id ? (venues.get(d.activity_id) ?? null) : null, area: d?.area ?? null, startsAt: p.startsAt as string },
      members: data.memberships
        .filter((m) => m.postId === p.id)
        .map((m) => ({ id: m.userId, name: names.get(m.userId), role: m.role, joinedAt: m.joinedAt, answer: answers.get(`${p.id}|${m.userId}`) ?? null })),
      chat: chat.filter((c) => c.post_id === p.id).map((c) => ({ memberId: c.user_id, at: c.created_at, body: c.body })),
    });
  }
  return out;
}

/** Asks the judge about every outing in the window, a few at a time. Sends each plan chat, anonymised, to Claude. */
export async function judgeOutings(
  db: SupabaseClient,
  data: PilotData,
  opts: { model?: string; concurrency?: number } = {},
): Promise<JudgedOuting[]> {
  const evidence = [...(await outingEvidence(db, data)).entries()];
  const results: JudgedOuting[] = new Array(evidence.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(opts.concurrency ?? 1, evidence.length) }, async () => {
      while (next < evidence.length) {
        const i = next++;
        const [postId, e] = evidence[i];
        const rule = ruleVerdict(e.members);
        try {
          results[i] = { postId, rule, judgement: await judgeOuting(e, { model: opts.model }), error: null };
        } catch (err) {
          results[i] = { postId, rule, judgement: null, error: err instanceof Error ? err.message : String(err) };
        }
      }
    }),
  );
  return results;
}

/** Counts only: no names, chat or post text. Outings with a concern are listed by id for review. */
export function formatJudgedOutings(judged: JudgedOuting[]): string {
  if (judged.length === 0) return "LLM judge: no outings to judge.";
  const counts: Record<OutingVerdict, number> = { successful: 0, not_successful: 0, unclear: 0 };
  let disagree = 0;
  const concerns: string[] = [];
  const failed = judged.filter((j) => !j.judgement);
  for (const j of judged) {
    if (!j.judgement) continue;
    counts[j.judgement.verdict]++;
    if (j.rule !== "unclear" && j.rule !== j.judgement.verdict) disagree++;
    if (j.judgement.concern) concerns.push(j.postId);
  }
  return [
    "LLM judge (each outing's answers and plan chat, anonymised; see evals/outings):",
    `  successful: ${counts.successful}, not successful: ${counts.not_successful}, unclear: ${counts.unclear} (of ${judged.length} outings${failed.length ? `, ${failed.length} could not be judged` : ""})`,
    `  outings where the answers settle it one way and the judge the other: ${disagree}`,
    `  someone described feeling unsafe or pressured: ${concerns.length}${concerns.length ? ` (posts ${concerns.join(", ")}; review these)` : ""}`,
  ].join("\n");
}
