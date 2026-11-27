import type { SupabaseClient } from "@supabase/supabase-js";
import { RANKER_VARIANTS, type RankerVariant } from "@/lib/matcher/score";

/**
 * Recommendation telemetry: which version made each pick, what was shown
 * (impression), and what the person did with it (click on a link, propose a
 * draft, join). scripts/pilot-report.ts turns these into the top-3 hit rate per
 * version; docs/pilot.md defines it.
 */

export type RecEventName = "impression" | "click" | "propose" | "join" | "dismiss";

const isVariant = (value: string | undefined): value is RankerVariant =>
  (RANKER_VARIANTS as readonly string[]).includes(value ?? "");

/** The two versions the pilot compares unless OFFHOURS_PILOT_ARMS names others. */
export const DEFAULT_PILOT_ARMS: readonly RankerVariant[] = ["mood_profile", "no_memory"];

export function pilotArms(): RankerVariant[] {
  const named = (process.env.OFFHOURS_PILOT_ARMS ?? "").split(",").map((s) => s.trim());
  const arms = [...new Set(named.filter(isVariant))];
  return arms.length >= 2 ? arms : [...DEFAULT_PILOT_ARMS];
}

/** FNV-1a: a stable, evenly spread number from a string. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/**
 * Which ranking version this person gets.
 *   OFFHOURS_RANKER_VARIANT=<version>  everyone gets that version
 *   OFFHOURS_RANKER_VARIANT=split      each person is assigned one of the pilot
 *                                      arms at random, and always the same one
 *                                      (a hash of their id and OFFHOURS_PILOT_SALT)
 *   unset                              mood_profile
 */
export function variantFor(userId: string): RankerVariant {
  const chosen = process.env.OFFHOURS_RANKER_VARIANT;
  if (chosen === "split") {
    const arms = pilotArms();
    const salt = process.env.OFFHOURS_PILOT_SALT ?? "offhours-pilot";
    return arms[hash(`${salt}:${userId}`) % arms.length];
  }
  return isVariant(chosen) ? chosen : "mood_profile";
}

export interface RecEventInput {
  event: RecEventName;
  variant?: RankerVariant;
  activityId?: string | null;
  postId?: string | null;
  rank?: number;
  score?: number;
  sourceMessageId?: string | null;
}

/** Telemetry never breaks a user-facing flow: failures are logged and swallowed. */
export async function logRecEvents(
  db: SupabaseClient,
  userId: string,
  events: RecEventInput[],
): Promise<void> {
  if (events.length === 0) return;
  const { error } = await db.from("rec_events").insert(
    events.map((e) => ({
      user_id: userId,
      event: e.event,
      ranker_variant: e.variant ?? variantFor(userId),
      activity_id: e.activityId ?? null,
      post_id: e.postId ?? null,
      rank: e.rank ?? null,
      score: e.score ?? null,
      source_message_id: e.sourceMessageId ?? null,
    })),
  );
  if (error) console.error(`logRecEvents: ${error.message}`);
}

export function logRecEvent(db: SupabaseClient, userId: string, event: RecEventInput): Promise<void> {
  return logRecEvents(db, userId, [event]);
}
