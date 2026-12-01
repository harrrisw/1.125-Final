import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Per-person limits on what costs money (each companion turn runs several
 * model calls) or reaches other people (messages, posts, reports). Counted
 * from the person's own recent rows, so they hold across server instances
 * without any extra store. A burst sent in parallel can pass a limit by the
 * number of requests in flight; the next one after them is refused.
 *
 * Generous for a person, tight for a script. Each is checked before the work.
 */

interface Rule {
  max: number;
  minutes: number;
}

interface LimitSpec {
  table: string;
  /** The column that names the person. */
  owner: string;
  /** Only rows matching these columns (one value, or any of several) count. */
  where?: Record<string, string | string[]>;
  rules: Rule[];
  reason: string;
}

export const LIMITS = {
  chat: {
    table: "messages",
    owner: "user_id",
    where: { role: "user" },
    rules: [
      { max: 15, minutes: 5 },
      { max: 200, minutes: 24 * 60 },
    ],
    reason: "That is a lot of messages in a short time. Take a breather and try again in a few minutes.",
  },
  planChat: {
    table: "thread_messages",
    owner: "user_id",
    rules: [{ max: 30, minutes: 5 }],
    reason: "You are sending messages very quickly. Wait a few minutes and try again.",
  },
  directMessages: {
    table: "dm_messages",
    owner: "sender_id",
    rules: [
      { max: 30, minutes: 5 },
      { max: 300, minutes: 24 * 60 },
    ],
    reason: "You are sending messages very quickly. Wait a few minutes and try again.",
  },
  posts: {
    table: "pending_actions",
    owner: "user_id",
    where: { proposed_by: "user", type: ["post_mood", "post_plan"] },
    rules: [{ max: 20, minutes: 60 }],
    reason: "You have posted a lot in the last hour. Try again a bit later.",
  },
  reports: {
    table: "reports",
    owner: "reporter_id",
    rules: [{ max: 10, minutes: 24 * 60 }],
    reason: "You have sent a lot of reports today. If something urgent is happening, contact the team directly.",
  },
} satisfies Record<string, LimitSpec>;

export type LimitName = keyof typeof LIMITS;

/** Whether this person may go ahead: null if so, otherwise the reason to show them. */
export async function overLimit(db: SupabaseClient, userId: string, name: LimitName, now = Date.now()): Promise<string | null> {
  const spec: LimitSpec = LIMITS[name];
  const longest = Math.max(...spec.rules.map((r) => r.minutes));
  const most = Math.max(...spec.rules.map((r) => r.max));
  let query = db
    .from(spec.table)
    .select("created_at")
    .eq(spec.owner, userId)
    .gte("created_at", new Date(now - longest * 60_000).toISOString());
  for (const [column, value] of Object.entries(spec.where ?? {})) {
    query = Array.isArray(value) ? query.in(column, value) : query.eq(column, value);
  }
  const { data, error } = await query.order("created_at", { ascending: false }).limit(most);
  if (error) {
    // A limit is a guard against floods, not a reason to turn people away when it cannot be read.
    console.error(`limit ${name} could not be checked`, error.message);
    return null;
  }
  const times = (data as { created_at: string }[]).map((r) => new Date(r.created_at).getTime());
  for (const rule of spec.rules) {
    const since = now - rule.minutes * 60_000;
    if (times.filter((t) => t >= since).length >= rule.max) return spec.reason;
  }
  return null;
}
