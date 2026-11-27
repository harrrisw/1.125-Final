import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * The pilot's own pieces in the app: asking people whether a plan they were
 * in actually happened. Definitions and the report live in docs/pilot.md and
 * scripts/pilot-report.ts.
 */

export const CHECKIN_ANSWERS = ["went", "skipped", "cancelled"] as const;
export type CheckinAnswer = (typeof CHECKIN_ANSWERS)[number];

export interface PendingCheckin {
  postId: string;
  body: string;
  area: string | null;
  startsAt: string;
}

/** Codes Postgres and PostgREST use when 0005_pilot.sql has not been run yet. */
const NOT_SET_UP = new Set(["42883", "42P01", "PGRST202"]);

/** Plans the person was in that started recently and still need an answer. Never throws. */
export async function pendingCheckins(db: SupabaseClient): Promise<PendingCheckin[]> {
  const { data, error } = await db.rpc("pending_checkins");
  if (error) {
    if (!NOT_SET_UP.has(error.code ?? "")) console.error(`pendingCheckins: ${error.message}`);
    return [];
  }
  return (data as { post_id: string; body: string; area: string | null; starts_at: string }[]).map((r) => ({
    postId: r.post_id,
    body: r.body,
    area: r.area,
    startsAt: r.starts_at,
  }));
}

export type CheckinResult = { ok: true } | { ok: false; status: number; reason: string };

const CHECK_VIOLATION = "23514";

export async function recordCheckin(
  db: SupabaseClient,
  postId: string,
  answer: CheckinAnswer,
): Promise<CheckinResult> {
  const { error } = await db.rpc("record_outing_checkin", { p_post_id: postId, p_answer: answer });
  if (!error) return { ok: true };
  if (error.code === CHECK_VIOLATION) {
    const reason = error.message.trim();
    return { ok: false, status: 409, reason: reason.charAt(0).toUpperCase() + reason.slice(1) + "." };
  }
  if (NOT_SET_UP.has(error.code ?? "")) {
    return { ok: false, status: 503, reason: "Check-ins are not set up yet." };
  }
  console.error(`recordCheckin: ${error.message}`);
  return { ok: false, status: 500, reason: "That did not go through. Try again." };
}
