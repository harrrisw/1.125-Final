/**
 * Offline ranking comparison, top-3.
 *   npm run eval:ranking
 *
 * Runs the real matching code (hours and travel checks in
 * src/lib/matcher/visit.ts, scoring in src/lib/matcher/score.ts) over the seed
 * catalog, with no database, no embeddings and no LLM. Interest similarity,
 * which stands in for long-term memory, is simulated from tag overlap.
 *
 * Four rankings are compared on the same options:
 *   mood_profile  what the app uses: mood, company and memory
 *   no_memory     mood and company only: does memory improve the choices?
 *   profile_only  memory only: does mood improve the choices?
 *   nearest       the simplest baseline: whatever is quickest to reach
 *
 * It also counts how many picks the app would have offered before the hours
 * and travel checks that could not actually be visited at the scenario's time.
 *
 * The scenarios are hand-written, and their labels are one person's
 * judgement (see their note).
 */
import { COMMUNITY } from "@/lib/config";
import { loadSeedActivities } from "@/lib/integrations/seed";
import type { ActivityInput } from "@/lib/integrations/sources";
import { rank, type RankerVariant } from "@/lib/matcher/score";
import { planVisit, withVisits, type VisitContext } from "@/lib/matcher/visit";
import type { Candidate, CurrentState, Social } from "@/lib/types";
import scenarioFile from "./scenarios.json";

interface Scenario {
  name: string;
  /** When the person is asking, with its UTC offset. */
  at: string;
  interests: string[];
  dislikes: string[];
  state: { mood: string[]; energy: number | null; social: string | null; timeBudgetMinutes: number | null };
  relevant: string[];
}

type Ranker = RankerVariant | "nearest";
const RANKERS: Ranker[] = ["mood_profile", "no_memory", "profile_only", "nearest"];
const TOP_K = 3;

/** Stand-in for embedding similarity: share of the user's tags the activity carries, mapped to 0.2..0.8. */
function tagSimilarity(userTags: string[], activity: ActivityInput): number {
  if (userTags.length === 0) return 0;
  const activityTags = new Set(
    [...activity.tags, activity.category ?? ""].map((t) => t.toLowerCase()),
  );
  const matches = userTags.filter((t) => activityTags.has(t.toLowerCase())).length;
  return matches === 0 ? 0.2 : 0.2 + 0.6 * (matches / userTags.length);
}

function toCandidate(activity: ActivityInput, scenario: Scenario): Candidate {
  return {
    id: activity.externalId,
    kind: "activity",
    title: activity.title,
    description: activity.description ?? null,
    category: activity.category ?? null,
    tags: activity.tags,
    venueName: activity.venueName ?? null,
    area: activity.area ?? null,
    lat: activity.lat ?? null,
    lng: activity.lng ?? null,
    startsAt: activity.startsAt ?? null,
    durationMinutes: activity.durationMinutes ?? null,
    energy: activity.energy ?? null,
    noise: activity.noise ?? null,
    groupFit: activity.groupFit,
    url: activity.url ?? null,
    openingHours: activity.openingHours ?? null,
    hoursCheckedAt: activity.hoursCheckedAt ?? null,
    hoursNote: activity.hoursNote ?? null,
    interestSim: tagSimilarity(scenario.interests, activity),
    dislikeSim: tagSimilarity(scenario.dislikes, activity),
  };
}

function toState(scenario: Scenario, now: Date): CurrentState {
  return {
    mood: scenario.state.mood,
    energy: scenario.state.energy,
    social: scenario.state.social as Social | null,
    timeBudgetMinutes: scenario.state.timeBudgetMinutes,
    expiresAt: new Date(now.getTime() + 6 * 3_600_000).toISOString(),
  };
}

/** The same window the app uses for "now": four hours, or longer if they have more time. */
function contextFor(scenario: Scenario): VisitContext {
  const from = new Date(scenario.at);
  const spanMinutes = Math.max(240, scenario.state.timeBudgetMinutes ?? 0);
  return {
    window: { from, to: new Date(from.getTime() + spanMinutes * 60_000) },
    origin: COMMUNITY.center,
    timeBudgetMinutes: scenario.state.timeBudgetMinutes,
  };
}

function topK(options: Candidate[], state: CurrentState, ranker: Ranker): Candidate[] {
  if (ranker === "nearest") {
    const minutes = (c: Candidate) => c.visit?.travelMinutes ?? Number.POSITIVE_INFINITY;
    return [...options]
      .sort((a, b) => minutes(a) - minutes(b) || (a.id < b.id ? -1 : 1))
      .slice(0, TOP_K);
  }
  return rank(options, state, ranker)
    .slice(0, TOP_K)
    .map((s) => s.candidate);
}

const pct = (n: number) => `${Math.round(n * 100)}%`.padStart(4);

function main() {
  const activities = loadSeedActivities();
  const scenarios = scenarioFile.scenarios as Scenario[];
  const totals = Object.fromEntries(RANKERS.map((r) => [r, { hits: 0, precision: 0 }])) as Record<
    Ranker,
    { hits: number; precision: number }
  >;
  let shownBefore = 0;
  let impossibleBefore = 0;
  let reachableLabels = 0;
  let totalLabels = 0;

  for (const scenario of scenarios) {
    const ctx = contextFor(scenario);
    const state = toState(scenario, ctx.window.from);
    const all = activities.map((a) => toCandidate(a, scenario));
    const possible = withVisits(all, ctx);
    const possibleIds = new Set(possible.map((c) => c.id));
    const when = new Intl.DateTimeFormat("en-US", {
      timeZone: COMMUNITY.timezone,
      weekday: "short",
      hour: "numeric",
      minute: "2-digit",
    }).format(ctx.window.from);

    console.log(`\n${scenario.name}`);
    console.log(`  ${when}; ${possible.length} of ${all.length} places possible`);

    // What the app would have offered before checking hours and travel.
    const before = topK(all, state, "mood_profile");
    const impossible = before.filter((c) => !planVisit(c, ctx));
    shownBefore += before.length;
    impossibleBefore += impossible.length;
    if (impossible.length > 0) {
      console.log(`  ${"before checks".padEnd(13)} ${impossible.map((c) => c.id).join(", ")} could not be visited`);
    }

    const labelled = scenario.relevant.filter((id) => possibleIds.has(id));
    totalLabels += scenario.relevant.length;
    reachableLabels += labelled.length;

    for (const ranker of RANKERS) {
      const picks = topK(possible, state, ranker).map((c) => c.id);
      const relevant = picks.filter((id) => scenario.relevant.includes(id));
      totals[ranker].hits += relevant.length > 0 ? 1 : 0;
      totals[ranker].precision += relevant.length / TOP_K;
      const shown = picks.map((id) => (scenario.relevant.includes(id) ? `[${id}]` : id)).join(", ");
      console.log(`  ${ranker.padEnd(13)} ${shown}`);
    }
  }

  const n = scenarios.length;
  console.log(`\nTop-${TOP_K} over ${n} scenarios ([brackets] above = labelled relevant)`);
  for (const ranker of RANKERS) {
    console.log(
      `  ${ranker.padEnd(13)} hit rate ${pct(totals[ranker].hits / n)}   precision ${pct(totals[ranker].precision / n)}`,
    );
  }
  console.log(
    `\nBefore the hours and travel checks, ${impossibleBefore} of ${shownBefore} top-${TOP_K} picks could not have been visited at the scenario's time (closed, dark, unreachable, or too long a trip for the free time). After them, none.`,
  );
  console.log(`${reachableLabels} of ${totalLabels} labelled places were possible at their scenario's time.`);
  console.log(`\n${scenarioFile.note}`);
}

main();
