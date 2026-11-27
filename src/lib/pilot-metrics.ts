import { COMMUNITY } from "@/lib/config";

/**
 * The pilot's numbers, computed exactly as docs/pilot.md defines them. Pure:
 * scripts/pilot-report.ts gathers the rows, this turns them into the report,
 * and tests/pilot.test.ts checks each definition.
 */

export type CheckinAnswer = "went" | "skipped" | "cancelled";

export interface PilotData {
  window: { from: Date; to: Date };
  /** Pilot accounts: everyone signed up by the end, minus the team's and test accounts. */
  cohort: string[];
  /** Messages people wrote to the companion (not its replies). */
  chatMessages: { userId: string; at: string }[];
  posts: { id: string; authorId: string; type: "mood" | "plan"; createdAt: string; startsAt: string | null }[];
  memberships: { postId: string; userId: string; role: "host" | "member"; joinedAt: string }[];
  recEvents: {
    userId: string;
    event: string;
    variant: string;
    activityId: string | null;
    postId: string | null;
    sourceMessageId: string | null;
    at: string;
  }[];
  checkins: { postId: string; userId: string; answer: CheckinAnswer }[];
  memoryFeedback: { verdict: "confirmed" | "corrected" | "rejected"; at: string }[];
  safety: {
    reports: number;
    blocks: number;
    /** Drafts that ended "failed": moderation said no, or publishing failed. */
    failedDrafts: number;
    /** Posts without an executed draft of the right type by their author. Must be 0. */
    unintendedPosts: number;
  };
}

export interface Rate {
  count: number;
  of: number;
  /** null when there is nothing to divide by. */
  rate: number | null;
  /** 95% Wilson interval, which stays sensible for small numbers. */
  low: number | null;
  high: number | null;
}

export function rate(count: number, of: number): Rate {
  if (of === 0) return { count, of, rate: null, low: null, high: null };
  const p = count / of;
  const z = 1.96;
  const denom = 1 + (z * z) / of;
  const center = (p + (z * z) / (2 * of)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / of + (z * z) / (4 * of * of))) / denom;
  return { count, of, rate: p, low: Math.max(0, center - margin), high: Math.min(1, center + margin) };
}

export interface ArmResult {
  variant: string;
  people: number;
  searches: number;
  hitRate: Rate;
}

export interface PilotReport {
  cohort: number;
  active: number;
  joinRate: Rate;
  /** The same joiners over everyone in the cohort, active or not. */
  joinRateOfSignups: Rate;
  hosts: number;
  outings: number;
  successfulOutings: number;
  cancelledOutings: number;
  checkinResponse: Rate;
  arms: ArmResult[];
  memoryKept: Rate;
  memoryFeedback: Record<"confirmed" | "corrected" | "rejected", number>;
  safety: PilotData["safety"];
}

/** A search's picks count as a hit when the person acts on one within this long. */
export const HIT_WINDOW_MS = 24 * 3_600_000;
const RESPONSES = new Set(["click", "propose", "join"]);

export function computePilotReport(d: PilotData): PilotReport {
  const from = d.window.from.getTime();
  const to = d.window.to.getTime();
  const inWindow = (iso: string) => {
    const t = new Date(iso).getTime();
    return t >= from && t < to;
  };
  const cohort = new Set(d.cohort);
  const authorOf = new Map(d.posts.map((p) => [p.id, p.authorId]));

  // Active: wrote to the companion, posted, or joined something during the window.
  const active = new Set<string>();
  for (const m of d.chatMessages) if (cohort.has(m.userId) && inWindow(m.at)) active.add(m.userId);
  for (const p of d.posts) if (cohort.has(p.authorId) && inWindow(p.createdAt)) active.add(p.authorId);

  // Joined: became a member of a plan someone else posted, during the window.
  const planIds = new Set(d.posts.filter((p) => p.type === "plan").map((p) => p.id));
  const joined = new Set<string>();
  for (const m of d.memberships) {
    if (!cohort.has(m.userId) || m.role !== "member" || !inWindow(m.joinedAt)) continue;
    active.add(m.userId);
    if (planIds.has(m.postId) && authorOf.get(m.postId) !== m.userId) joined.add(m.userId);
  }

  const hosts = new Set(
    d.posts.filter((p) => p.type === "plan" && cohort.has(p.authorId) && inWindow(p.createdAt)).map((p) => p.authorId),
  );

  // Outings: plans that started in the window and that someone besides the host joined.
  const membersOf = new Map<string, PilotData["memberships"]>();
  for (const m of d.memberships) membersOf.set(m.postId, [...(membersOf.get(m.postId) ?? []), m]);
  const answerOf = new Map(d.checkins.map((c) => [`${c.postId}|${c.userId}`, c.answer]));
  let outings = 0;
  let successful = 0;
  let cancelled = 0;
  let asked = 0;
  let answered = 0;
  for (const p of d.posts) {
    if (p.type !== "plan" || !p.startsAt || !inWindow(p.startsAt)) continue;
    const members = membersOf.get(p.id) ?? [];
    if (!members.some((m) => m.role === "member")) continue;
    outings++;
    const answers = members.map((m) => ({ role: m.role, answer: answerOf.get(`${p.id}|${m.userId}`) }));
    asked += members.length;
    answered += answers.filter((a) => a.answer).length;
    const went = answers.filter((a) => a.answer === "went");
    // Successful: at least two people say they went, and one of them joined rather than hosted.
    if (went.length >= 2 && went.some((a) => a.role === "member")) successful++;
    else if (went.length === 0 && answers.some((a) => a.answer === "cancelled")) cancelled++;
  }

  // Searches: one set of picks shown in answer to one message.
  const searches = new Map<string, { userId: string; variant: string; start: number; items: Set<string> }>();
  for (const e of d.recEvents) {
    if (e.event !== "impression" || !cohort.has(e.userId) || !inWindow(e.at)) continue;
    const key = `${e.userId}|${e.sourceMessageId ?? e.at.slice(0, 16)}`;
    const t = new Date(e.at).getTime();
    const search = searches.get(key) ?? { userId: e.userId, variant: e.variant, start: t, items: new Set<string>() };
    search.start = Math.min(search.start, t);
    const item = e.activityId ?? e.postId;
    if (item) search.items.add(item);
    searches.set(key, search);
  }
  const responses = d.recEvents.filter((e) => RESPONSES.has(e.event));
  const byVariant = new Map<string, { people: Set<string>; searches: number; hits: number }>();
  for (const s of searches.values()) {
    const arm = byVariant.get(s.variant) ?? { people: new Set<string>(), searches: 0, hits: 0 };
    arm.people.add(s.userId);
    arm.searches++;
    const hit = responses.some((r) => {
      const t = new Date(r.at).getTime();
      const item = r.activityId ?? r.postId;
      return r.userId === s.userId && item !== null && s.items.has(item) && t >= s.start && t <= s.start + HIT_WINDOW_MS;
    });
    if (hit) arm.hits++;
    byVariant.set(s.variant, arm);
  }
  const arms = [...byVariant.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([variant, arm]) => ({
      variant,
      people: arm.people.size,
      searches: arm.searches,
      hitRate: rate(arm.hits, arm.searches),
    }));

  const feedback = { confirmed: 0, corrected: 0, rejected: 0 };
  for (const f of d.memoryFeedback) if (inWindow(f.at)) feedback[f.verdict]++;
  const reviewed = feedback.confirmed + feedback.corrected + feedback.rejected;

  return {
    cohort: cohort.size,
    active: active.size,
    joinRate: rate(joined.size, active.size),
    joinRateOfSignups: rate(joined.size, cohort.size),
    hosts: hosts.size,
    outings,
    successfulOutings: successful,
    cancelledOutings: cancelled,
    checkinResponse: rate(answered, asked),
    arms,
    memoryKept: rate(feedback.confirmed, reviewed),
    memoryFeedback: feedback,
    safety: d.safety,
  };
}

const pct = (r: Rate) =>
  r.rate === null
    ? `n/a (0 to divide by)`
    : `${Math.round(r.rate * 100)}% (${r.count} of ${r.of}; 95% interval ${Math.round((r.low ?? 0) * 100)}-${Math.round((r.high ?? 0) * 100)}%)`;

export function formatPilotReport(r: PilotReport, window: { from: Date; to: Date }): string {
  const at = (d: Date) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone: COMMUNITY.timezone,
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(d);
  const lines = [
    `Offhours pilot report, ${at(window.from)} to ${at(window.to)} (Boston time)`,
    "",
    `People: ${r.cohort} pilot accounts, ${r.active} active during the window`,
    `Join rate (target >= 30%): ${pct(r.joinRate)}`,
    `  over all pilot accounts instead: ${pct(r.joinRateOfSignups)}`,
    `People who hosted a plan: ${r.hosts}`,
    "",
    `Outings (plans that started in the window and someone joined): ${r.outings}`,
    `  successful (2+ say they went, including a joiner): ${r.successfulOutings}`,
    `  reported as not happening: ${r.cancelledOutings}`,
    `  "Did it happen?" answered: ${pct(r.checkinResponse)}`,
    "",
    "Top-3 hit rate by ranking version (a pick tapped, drafted or joined within 24 hours):",
    ...(r.arms.length === 0
      ? ["  no searches yet"]
      : r.arms.map((a) => `  ${a.variant.padEnd(13)} ${pct(a.hitRate)} over ${a.searches} searches by ${a.people} people`)),
    "",
    `Memory kept as written, of those reviewed: ${pct(r.memoryKept)}`,
    `  confirmed ${r.memoryFeedback.confirmed}, corrected ${r.memoryFeedback.corrected}, rejected ${r.memoryFeedback.rejected}`,
    "",
    `Safety: ${r.safety.unintendedPosts} unintended posts (must be 0), ${r.safety.failedDrafts} drafts stopped or failed, ${r.safety.reports} reports, ${r.safety.blocks} blocks`,
    "",
    "Small numbers: read the intervals, not just the percentages. See docs/pilot.md.",
  ];
  return lines.join("\n");
}
