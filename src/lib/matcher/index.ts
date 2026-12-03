import type { SupabaseClient } from "@supabase/supabase-js";
import { COMMUNITY, PICKS, RERANK_POOL } from "@/lib/config";
import { loadCandidates } from "@/lib/matcher/candidates";
import { applyHardFilters, resolveWindow, type TimeWindow } from "@/lib/matcher/filters";
import { placeAlternatives } from "@/lib/areas";
import { applyNear, applyTopic, topicTerms } from "@/lib/matcher/focus";
import { rerank, type Pick } from "@/lib/matcher/rerank";
import { rank, varied, type RankerVariant } from "@/lib/matcher/score";
import { withVisits } from "@/lib/matcher/visit";
import { loadState } from "@/lib/memory/state";
import { variantFor, type RecEventInput } from "@/lib/telemetry";

/**
 * The matcher, end to end:
 *   candidates -> hard filters -> open, reachable and fits the time (visit.ts)
 *     -> near (optional) -> heuristic score -> topic (optional) -> LLM re-rank -> picks
 *
 * One matcher serves every source (places, events, open plans), which is what
 * lets the profile-only vs mood+profile comparison be a single flag.
 */

export interface FindPicksInput {
  from?: string;
  to?: string;
  /** What this search is for, in the user's words ("art", "a film"). */
  lookingFor?: string | null;
  /** A neighborhood or town to stay in or near. */
  near?: string | null;
  /** Memory lines passed to the re-ranker for its reasons. */
  memories: string[];
  variant?: RankerVariant;
  sourceMessageId?: string | null;
  now?: Date;
}

export interface FindPicksResult {
  window: TimeWindow;
  variant: RankerVariant;
  considered: number;
  /** Whether anything matched; null when not asked. When false, the picks are not what was asked for. */
  matched: { lookingFor: boolean | null; near: boolean | null };
  picks: Pick[];
}

export async function findPicks(
  db: SupabaseClient,
  userId: string,
  input: FindPicksInput,
): Promise<FindPicksResult> {
  const now = input.now ?? new Date();
  const variant = input.variant ?? variantFor(userId);

  const state = await loadState(db, userId, now);
  const window = resolveWindow({ from: input.from, to: input.to }, now, state?.timeBudgetMinutes ?? null);

  const all = await loadCandidates(db, userId, window, {
    terms: input.lookingFor ? [...new Set(topicTerms(input.lookingFor).flat())] : [],
    near: input.near ? placeAlternatives(input.near) : [],
  });
  // Then only what is open, reachable and fits the free time they mentioned.
  const eligible = withVisits(
    applyHardFilters(all, { window, center: COMMUNITY.center, radiusKm: COMMUNITY.radiusKm }),
    { window, origin: COMMUNITY.center, timeBudgetMinutes: state?.timeBudgetMinutes ?? null },
  );

  // Focus applies to both ranker variants alike, so the comparison stays fair.
  const near = applyNear(eligible, input.near);
  const topic = applyTopic(rank(near.items, state, variant), input.lookingFor);
  const picks = await rerank(varied(topic.items, RERANK_POOL), {
    // Each comparison version keeps out of the re-ranker what its scoring leaves
    // out (the mood for profile_only, memory for no_memory), or the comparison is unfair.
    state: variant === "profile_only" ? null : state,
    memories: variant === "no_memory" ? [] : input.memories,
    limit: PICKS,
    request: describeRequest(input.lookingFor, input.near),
  });

  return {
    window,
    variant,
    considered: eligible.length,
    matched: { lookingFor: topic.matched, near: near.matched },
    picks,
  };
}

/**
 * The telemetry row for a pick the person saw. findPicks logs nothing itself:
 * a turn can search more than once and show only some of the picks
 * (src/lib/agent/cards.ts), and the hit rate counts only what was shown.
 */
export function impressionOf(p: Pick, variant: RankerVariant, sourceMessageId: string | null): RecEventInput {
  return {
    event: "impression",
    variant,
    activityId: p.candidate.kind === "activity" ? p.candidate.id : null,
    postId: p.candidate.kind === "open_plan" ? p.candidate.id : null,
    rank: p.rank,
    score: p.score.total,
    sourceMessageId,
  };
}

function describeRequest(lookingFor?: string | null, near?: string | null): string | null {
  const what = lookingFor?.trim();
  const where = near?.trim();
  if (!what && !where) return null;
  return [what ? `looking for: ${what}` : null, where ? `near: ${where}` : null].filter(Boolean).join("; ");
}
