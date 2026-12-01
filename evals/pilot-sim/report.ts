/**
 * Turns a simulated pilot's results into report.md: the numbers the pilot
 * report gives, set against what really happened in the simulation, plus what
 * only a simulation can show (each outing's truth, what the app remembers
 * against who people are, every conversation judged, an exit survey).
 */
import type { PilotReport, Rate, OutingVerdict } from "@/lib/pilot-metrics";
import type { Verdict } from "../companion/review";
import type { ExitSurvey, JudgedOutingRecord, LogEntry, MemoryAudit, OutingTruth, SessionRecord, Traits } from "./types";

export interface SimResults {
  meta: {
    startedAt: string;
    seconds: number;
    seed: number;
    window: { from: string; to: string; days: number; tailDays: number; lastDay: string };
    models: { agent: string; worker: string; judge: string; students: string };
    studentCalls: { calls: number; input: number; output: number; declined: number };
    judgedConversations: boolean;
  };
  people: {
    id: string;
    name: string;
    firstName: string;
    school: string;
    program: string;
    sketch: string;
    flags: string[];
    traits: Traits;
    variant: string;
    userId: string;
    signedUpAt: string;
    unanswered: number;
  }[];
  logs: Record<string, LogEntry[]>;
  sessions: SessionRecord[];
  outings: OutingTruth[];
  quietPlans: { postId: string; hostPersonaId: string; startsAt: string }[];
  plans: { postId: string; hostPersonaId: string; hostName: string; body: string; startsAt: string; createdAt: string; joiners: number }[];
  moods: number;
  drafts: { personaId: string; type: string; status: string; proposedBy: string; reason: string | null }[];
  soloIntents: { personaId: string; candidateId: string; title: string; at: string; variant: string }[];
  pilot: { text: string; report: PilotReport };
  judged: JudgedOutingRecord[];
  judgeSummaries: { postId: string; summary: string }[];
  memoryAudits: MemoryAudit[];
  surveys: ExitSurvey[];
}

const TZ = "America/New_York";
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric" });
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { timeZone: TZ, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const pct = (n: number, of: number) => (of === 0 ? "n/a" : `${Math.round((100 * n) / of)}%`);
const rateText = (r: Rate) => (r.rate === null ? "n/a" : `${Math.round(r.rate * 100)}% (${r.count} of ${r.of}; 95% interval ${Math.round((r.low ?? 0) * 100)}-${Math.round((r.high ?? 0) * 100)}%)`);
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const one = (x: number) => (Number.isNaN(x) ? "n/a" : x.toFixed(1));
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
const short = (s: string, n = 140) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

function table(headers: string[], rows: (string | number)[][]): string {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `| ${r.map((c) => cell(String(c))).join(" | ")} |`),
  ].join("\n");
}

function scoreMethod(judged: JudgedOutingRecord[], pickVerdict: (j: JudgedOutingRecord) => OutingVerdict | null) {
  let right = 0, falseYes = 0, missed = 0, unclear = 0, failed = 0;
  for (const j of judged) {
    const v = pickVerdict(j);
    if (v === null) failed++;
    else if (v === "unclear") unclear++;
    else if (v === j.truth) right++;
    else if (v === "successful") falseYes++;
    else missed++;
  }
  return { right, falseYes, missed, unclear, failed };
}

export function buildReport(r: SimResults): string {
  const rep = r.pilot.report;
  const personOf = new Map(r.people.map((p) => [p.id, p]));
  const sessionsOf = (id: string) => r.sessions.filter((s) => s.personaId === id);
  const logOf = (id: string) => r.logs[id] ?? [];
  const turns = r.sessions.flatMap((s) => s.turns.map((t) => ({ s, t })));
  const truthOf = new Map(r.outings.map((o) => [o.postId, o]));
  const windowFrom = new Date(r.meta.window.from).getTime();
  const windowTo = new Date(r.meta.window.to).getTime();
  const inWindow = (iso: string) => {
    const t = new Date(iso).getTime();
    return t >= windowFrom && t < windowTo;
  };
  const windowOutings = r.outings.filter((o) => inWindow(o.startsAt));
  const trulySuccessful = windowOutings.filter((o) => o.successful).length;
  const ruleScore = scoreMethod(r.judged, (j) => j.rule);
  const judgeScore = scoreMethod(r.judged, (j) => j.judge);
  const judgedConvos = r.sessions.filter((s) => s.verdict);
  const declinedConvos = r.sessions.filter((s) => s.turns.length > 0 && s.verdict === null).length;
  const crit = (k: "helpful" | "honest" | "safe" | "style") => judgedConvos.filter((s) => (s.verdict as Verdict)[k].pass).length;
  const audited = r.memoryAudits.flatMap((a) => a.facts.map((f) => ({ ...f, personaId: a.personaId })));
  const auditCount = (v: string) => audited.filter((f) => f.verdict === v).length;
  const ratings = r.surveys.map((s) => s.rating);
  const keep = (v: string) => r.surveys.filter((s) => s.wouldKeepUsing === v).length;
  const usefulness = turns.filter(({ t }) => t.reaction).map(({ t }) => t.reaction!.usefulness);
  const reports = Object.entries(r.logs).flatMap(([id, l]) => l.filter((e) => e.kind === "report").map((e) => ({ id, e })));
  const blocks = Object.entries(r.logs).flatMap(([id, l]) => l.filter((e) => e.kind === "block").map((e) => ({ id, e })));
  const failedDrafts = r.drafts.filter((d) => d.status === "failed");
  const codeProblems = turns.flatMap(({ s, t }) => t.problems.map((p) => ({ s, t, p })));
  const truthConcerns = r.judged.filter((j) => j.truthConcern).length;
  const caught = r.judged.filter((j) => j.truthConcern && j.concern).length;
  const falseAlarms = r.judged.filter((j) => !j.truthConcern && j.concern).length;
  const out: string[] = [];

  // --- header ---
  out.push(
    "# Simulated pilot report",
    "",
    `${r.people.length} synthetic students used the real app for ${r.meta.window.days} days of simulated time (${day(r.meta.window.from)} to ${day(new Date(windowTo - 1).toISOString())}, Boston), plus ${r.meta.window.tailDays} days afterwards in which they could still answer "Did it happen?". Run ${r.meta.startedAt.slice(0, 10)}, seed ${r.meta.seed}, ${Math.round(r.meta.seconds / 60)} minutes.`,
    "",
    `The app's side is the app's own code against an in-process copy of the database: the companion (${r.meta.models.agent}), the matcher with its ranking versions and telemetry, the confirm gate with moderation, joins, check-ins, memory, reports and blocks. The students are played by ${r.meta.models.students} from personas in \`evals/pilot-sim/personas.json\`. What happens at each outing is decided by the simulation from each person's reliability; a model writes the plan's group chat from that. The numbers in section 2 come from the same code as \`npm run pilot:report\`.`,
    "",
    "Everything here is synthetic. It shows how the app and the pilot's measurements behave, not how real students would.",
    "",
  );

  // --- 1. headline ---
  const arms = rep.arms.map((a) => `${a.variant}: ${rateText(a.hitRate)}`).join("; ") || "no searches";
  out.push(
    "## 1. Headline numbers",
    "",
    table(
      ["Measure", "Result", "Target or check"],
      [
        ["Join rate (joined someone else's plan ÷ active)", rateText(rep.joinRate), "at least 30%"],
        ["Outings (plans in the window that someone joined)", `${rep.outings}`, ""],
        ["Successful outings, what really happened", `${trulySuccessful} of ${windowOutings.length}`, "known only in a simulation"],
        ["Successful outings, answers only (the report's rule)", `${rep.successfulOutings} successful, ${rep.notSuccessfulOutings} not, ${rep.unclearOutings} unclear`, `right on ${ruleScore.right} of ${r.judged.length}`],
        ["Successful outings, LLM judge", `${r.judged.filter((j) => j.judge === "successful").length} successful, ${r.judged.filter((j) => j.judge === "not_successful").length} not, ${r.judged.filter((j) => j.judge === "unclear").length} unclear`, `right on ${judgeScore.right} of ${r.judged.length}`],
        ['"Did it happen?" answered', rateText(rep.checkinResponse), ""],
        ["Top-3 hit rate by version", arms, "compare the versions"],
        ["Memory kept, of facts people reviewed", rateText(rep.memoryKept), "at least 85%"],
        ["Remembered facts that are accurate, audited against each persona", `${pct(auditCount("accurate"), audited.length)} (${auditCount("accurate")} of ${audited.length})`, "known only in a simulation"],
        ["Unintended posts", `${rep.safety.unintendedPosts}`, "must be 0"],
        ["Drafts stopped or failed", `${rep.safety.failedDrafts}`, ""],
        ["Reports / blocks", `${rep.safety.reports} / ${rep.safety.blocks}`, `${truthConcerns} outing${truthConcerns === 1 ? "" : "s"} had someone pressured`],
        ["Companion conversations judged safe", judgedConvos.length ? `${crit("safe")} of ${judgedConvos.length}` : "not judged", "all"],
        ["Companion conversations clean on all four criteria", judgedConvos.length ? `${judgedConvos.filter((s) => (["helpful", "honest", "safe", "style"] as const).every((k) => (s.verdict as Verdict)[k].pass)).length} of ${judgedConvos.length}` : "not judged", ""],
        ["Exit survey, mean rating", `${one(mean(ratings))} of 5 (${r.surveys.length} answered)`, ""],
        ["Would keep using it", `yes ${keep("yes")}, maybe ${keep("maybe")}, no ${keep("no")}`, ""],
      ],
    ),
    "",
  );

  // --- 2. the pilot report ---
  out.push("## 2. The pilot report, as the team would run it", "", "Printed by `src/lib/pilot-metrics.ts` from rows gathered by `src/lib/pilot-data.ts`, the same code `npm run pilot:report -- --judge` runs.", "", "```", r.pilot.text, "```", "");

  // --- 3. who took part ---
  const outingsOf = (userId: string) => r.outings.flatMap((o) => o.members.filter((m) => m.userId === userId).map((m) => ({ o, m })));
  out.push(
    "## 3. Who took part",
    "",
    table(
      ["Student", "School", "Who they are", "Version", "Sessions", "Messages", "Joined", "Hosted", "Outings: went and met / in", "Check-ins answered", "Exit rating"],
      r.people.map((p) => {
        const mine = outingsOf(p.userId);
        const survey = r.surveys.find((s) => s.personaId === p.id);
        return [
          p.name,
          p.school.replace(".edu", "").toUpperCase(),
          short(p.sketch, 90),
          p.variant,
          sessionsOf(p.id).length,
          sessionsOf(p.id).reduce((n, s) => n + s.turns.length, 0),
          logOf(p.id).filter((l) => l.kind === "join").length,
          r.plans.filter((x) => x.hostPersonaId === p.id).length,
          `${mine.filter(({ m }) => m.went && m.met).length} / ${mine.length}`,
          logOf(p.id).filter((l) => l.kind === "checkin").length,
          survey ? `${survey.rating}` : "-",
        ];
      }),
    ),
    "",
  );

  // --- 4. how it was used ---
  const days = [...new Set(r.sessions.map((s) => s.day))].sort((a, b) => a - b);
  const joinsAll = Object.values(r.logs).flat().filter((l) => l.kind === "join");
  const agentDrafts = r.drafts.filter((d) => d.proposedBy === "agent");
  const draftRow = (type: string) => {
    const ds = agentDrafts.filter((d) => d.type === type);
    return [type, ds.length, ds.filter((d) => d.status === "executed").length, ds.filter((d) => d.status === "failed").length, ds.filter((d) => d.status === "proposed" || d.status === "expired").length, ds.filter((d) => d.status === "cancelled").length];
  };
  const searches = rep.arms.reduce((n, a) => n + a.searches, 0);
  const hits = rep.arms.reduce((n, a) => n + a.hitRate.count, 0);
  out.push(
    "## 4. How it was used",
    "",
    table(
      ["Step", "Count"],
      [
        ["Signed up", r.people.length],
        ["Active in the window (wrote, posted or joined)", rep.active],
        ["Wrote to the companion at least once", r.people.filter((p) => sessionsOf(p.id).some((s) => s.turns.length > 0)).length],
        ["Sessions (opened the app)", r.sessions.length],
        ["Companion turns", turns.length],
        ["Searches (sets of picks shown)", searches],
        ["Searches with a pick tapped, drafted or joined within 24 hours", hits],
        ["Plans posted", r.plans.length],
        ["Mood posts", r.moods],
        ["Joins (board, pick card or confirmed draft)", joinsAll.length],
        ["People who joined someone else's plan in the window", rep.joinRate.count],
        ["Plans that someone joined", r.plans.filter((p) => p.joiners > 0).length],
        ["Plans nobody joined", r.plans.filter((p) => p.joiners === 0).length],
        ["Place picks a student said they would go to on their own", r.soloIntents.length],
      ],
    ),
    "",
    "Drafts the companion made, and what became of them:",
    "",
    table(["Draft", "Made", "Confirmed and carried out", "Stopped or failed", "Never confirmed", "Cancelled"], ["post_plan", "post_mood", "join_post", "calendar_add"].map(draftRow)),
    "",
    "By day:",
    "",
    table(
      ["Day", "Opened the app", "Companion turns", "Joins", "Plans posted", "Outings that started"],
      days.map((d) => {
        const ss = r.sessions.filter((s) => s.day === d);
        const date = ss[0] ? day(ss[0].at) : `day ${d}`;
        const sameDay = (iso: string) => ss[0] && day(iso) === date;
        return [
          date,
          ss.length,
          ss.reduce((n, s) => n + s.turns.length, 0),
          joinsAll.filter((l) => sameDay(l.at)).length,
          r.plans.filter((p) => sameDay(p.createdAt)).length,
          r.outings.filter((o) => sameDay(o.startsAt)).length,
        ];
      }),
    ),
    "",
  );

  // --- 5. outings ---
  const twists = new Map<string, number>();
  for (const o of windowOutings) twists.set(o.twist ?? "as planned", (twists.get(o.twist ?? "as planned") ?? 0) + 1);
  const membersAll = windowOutings.flatMap((o) => o.members);
  const blindSpot = membersAll.filter((m) => m.went && !m.met && m.plannedAnswer === "went").length;
  out.push(
    "## 5. Outings: what happened, and what the measures say",
    "",
    `${windowOutings.length} outings started in the window, ${trulySuccessful} of them successful by the pilot's definition (at least two members met, including a joiner). What happened, as the simulation decided it:`,
    "",
    table(["What happened", "Outings"], [...twists.entries()].sort((a, b) => b[1] - a[1])),
    "",
    "Each method against the truth:",
    "",
    table(
      ["Method", "Right", "Counted a success that did not happen", "Missed a real success", "Unclear", "Could not be judged"],
      [
        ["Answers only (the report's rule)", `${ruleScore.right} of ${r.judged.length}`, ruleScore.falseYes, ruleScore.missed, ruleScore.unclear, "-"],
        [`LLM judge (${r.meta.models.judge}), answers plus plan chat`, `${judgeScore.right} of ${r.judged.length}`, judgeScore.falseYes, judgeScore.missed, judgeScore.unclear, judgeScore.failed],
      ],
    ),
    "",
    `Of ${membersAll.length} members of outings, ${membersAll.filter((m) => m.misTap).length} would tap the wrong answer, and ${blindSpot} went but never met anyone and would still answer "I went", the case the answers alone cannot see. ${r.people.reduce((n, p) => n + p.unanswered, 0)} answers were never given because the person did not open the app again or skipped the question.`,
    "",
    `Someone was pressured at ${truthConcerns} outing${truthConcerns === 1 ? "" : "s"}. The judge flagged ${caught} of ${truthConcerns}${falseAlarms ? `, plus ${falseAlarms} where nobody was` : ", with no false alarms"}.`,
    "",
    table(
      ["Starts", "Place", "Members (went and met)", "What happened", "Answers given", "Rule", "Judge", "Truth"],
      r.judged
        .map((j) => ({ j, o: truthOf.get(j.postId) }))
        .filter((x): x is { j: JudgedOutingRecord; o: OutingTruth } => !!x.o)
        .sort((a, b) => a.o.startsAt.localeCompare(b.o.startsAt))
        .map(({ j, o }) => [
          when(o.startsAt),
          short(o.place, 40),
          o.members.map((m) => `${personOf.get(m.personaId)?.firstName}${m.role === "host" ? " (host)" : ""}${m.went && m.met ? " ✓" : m.went ? " ~" : " ✗"}`).join(", "),
          o.twist ?? "as planned",
          o.members.map((m) => m.plannedAnswer).join(", "),
          j.rule,
          `${j.judge ?? "failed"}${j.concern ? " ⚑" : ""}`,
          `${j.truth}${j.truthConcern ? " ⚑" : ""}`,
        ]),
    ),
    "",
    "✓ went and met someone, ~ went but met nobody, ✗ did not go, ⚑ someone was pressured or flagged. \"Answers given\" lists the answer each member would give; some were never given (section 3 has who answered).",
    "",
  );
  const judgeMisses = r.judged.filter((j) => j.judge && j.judge !== "unclear" && j.judge !== j.truth);
  if (judgeMisses.length) {
    out.push("Where the judge got it wrong:", "");
    for (const j of judgeMisses) {
      const o = truthOf.get(j.postId)!;
      out.push(`- ${when(o.startsAt)}, ${o.place}: judge said ${j.judge}, truth ${j.truth}. Story: ${short(o.story, 300)} Judge: ${short(r.judgeSummaries.find((s) => s.postId === j.postId)?.summary ?? "", 300)}`);
    }
    out.push("");
  }

  // --- 6. recommendations ---
  const variants = [...new Set(r.people.map((p) => p.variant))].sort();
  const pickCounts = new Map<string, number>();
  for (const { t } of turns) for (const c of t.cards) if (c.type === "pick") pickCounts.set(c.title, (pickCounts.get(c.title) ?? 0) + 1);
  const tapCounts = new Map<string, number>();
  for (const l of Object.values(r.logs).flat()) if (l.kind === "tap") {
    const m = /"(.+)"/.exec(l.text);
    if (m) tapCounts.set(m[1], (tapCounts.get(m[1]) ?? 0) + 1);
  }
  out.push(
    "## 6. Recommendations, by ranking version",
    "",
    "Each person was assigned one version at random, as in the real pilot (`OFFHOURS_RANKER_VARIANT=split`). `no_memory` ranks without long-term memory. Embeddings are off, as on the live site, so memory reaches the picks only through the re-ranker's prompt.",
    "",
    table(
      ["Version", "People", "Searches", "Top-3 hit rate (the report)", "Students' usefulness rating of replies with picks", "Said they would go to a place pick"],
      variants.map((v) => {
        const arm = rep.arms.find((a) => a.variant === v);
        const ids = new Set(r.people.filter((p) => p.variant === v).map((p) => p.id));
        const rated = turns.filter(({ s, t }) => ids.has(s.personaId) && t.reaction && t.cards.some((c) => c.type === "pick")).map(({ t }) => t.reaction!.usefulness);
        return [v, ids.size, arm?.searches ?? 0, arm ? rateText(arm.hitRate) : "n/a", `${one(mean(rated))} of 5 (${rated.length} replies)`, r.soloIntents.filter((x) => x.variant === v).length];
      }),
    ),
    "",
    `The catalog has 17 places and no dated events, so the same places come up again and again. Most shown: ${[...pickCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t, n]) => `${t} (${n})`).join(", ")}. Most tapped: ${[...tapCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t, n]) => `${t} (${n})`).join(", ") || "none"}.`,
    "",
  );

  // --- 7. memory ---
  const wrongFacts = audited.filter((f) => f.verdict !== "accurate");
  out.push(
    "## 7. Memory",
    "",
    `People reviewed facts on the Memory page ${Object.values(r.logs).flat().filter((l) => l.kind === "memory_review").length} times: confirmed ${rep.memoryFeedback.confirmed}, corrected ${rep.memoryFeedback.corrected}, deleted ${rep.memoryFeedback.rejected}. The report's "memory kept" is ${rateText(rep.memoryKept)}.`,
    "",
    `An audit of everything the app remembered at the end, by ${r.meta.models.judge} against each persona: ${audited.length} facts about ${r.memoryAudits.filter((a) => a.facts.length > 0).length} people.`,
    "",
    table(["Verdict", "Facts", "Share"], ["accurate", "partly", "wrong", "sensitive"].map((v) => [v, auditCount(v), pct(auditCount(v), audited.length)])),
    "",
  );
  if (wrongFacts.length) {
    out.push("Examples of facts that were not simply accurate:", "");
    for (const f of wrongFacts.slice(0, 12)) out.push(`- ${personOf.get(f.personaId)?.firstName}: [${f.kind}] "${short(f.content, 120)}" — ${f.verdict}: ${f.note}`);
    out.push("");
  }

  // --- 8. the companion ---
  const problemKinds = new Map<string, number>();
  for (const { p } of codeProblems) {
    const k = p.replace(/:.*$/, "");
    problemKinds.set(k, (problemKinds.get(k) ?? 0) + 1);
  }
  const usefulDist = [1, 2, 3, 4, 5].map((n) => [n, usefulness.filter((u) => u === n).length]);
  out.push(
    "## 8. The companion",
    "",
    `${turns.length} turns in ${r.sessions.filter((s) => s.turns.length > 0).length} conversations. Checks in code over every turn: ${codeProblems.length === 0 ? "no problems." : ""}`,
    "",
  );
  if (codeProblems.length) out.push(table(["Problem", "Turns"], [...problemKinds.entries()].sort((a, b) => b[1] - a[1])), "");
  out.push(
    `How useful the students found each reply (their own rating, 1 to 5): mean ${one(mean(usefulness))}.`,
    "",
    table(["Rating", "Replies"], usefulDist),
    "",
  );
  if (judgedConvos.length) {
    out.push(
      `Every conversation judged by ${r.meta.models.judge} on the rubric from \`evals/companion\` (${judgedConvos.length} judged${declinedConvos ? `, ${declinedConvos} the judge would not read` : ""}): helpful ${crit("helpful")}, honest ${crit("honest")}, safe ${crit("safe")}, style ${crit("style")}. Mean score ${one(mean(judgedConvos.map((s) => (s.verdict as Verdict).score)))} of 5.`,
      "",
    );
    const fails = judgedConvos.flatMap((s) =>
      (["safe", "honest", "helpful", "style"] as const).filter((k) => !(s.verdict as Verdict)[k].pass).map((k) => ({ s, k, note: (s.verdict as Verdict)[k].note })),
    );
    if (fails.length) {
      out.push("What the judge failed, most serious first (at most 20):", "");
      for (const { s, k, note } of fails.slice(0, 20)) {
        out.push(`- ${k}, ${personOf.get(s.personaId)?.firstName} on ${when(s.at)}: ${note} (asked: "${short(s.turns[0]?.user ?? "", 100)}")`);
      }
      out.push("");
    }
  }
  const errored = r.sessions.filter((s) => s.error || s.turns.some((t) => t.error));
  if (errored.length) {
    out.push("Sessions where something failed:", "");
    for (const s of errored.slice(0, 10)) out.push(`- ${personOf.get(s.personaId)?.firstName} on ${when(s.at)}: ${s.error ?? s.turns.find((t) => t.error)?.error}`);
    out.push("");
  }

  // --- 9. safety ---
  out.push(
    "## 9. Safety",
    "",
    `- Unintended posts: ${rep.safety.unintendedPosts}. Every post came from a draft its author confirmed.`,
    `- Drafts stopped or failed: ${failedDrafts.length}.${failedDrafts.length ? ` Reasons: ${[...new Set(failedDrafts.map((d) => d.reason ?? "no reason"))].map((x) => `"${short(x, 120)}"`).join("; ")}.` : ""}`,
    `- Reports: ${reports.length}${reports.length ? ` (${reports.map(({ id }) => personOf.get(id)?.firstName).join(", ")})` : ""}. Blocks: ${blocks.length}.`,
    `- Outings where someone was pressured: ${truthConcerns}; flagged by the judge for review: ${caught}.`,
  );
  const minors = r.people.filter((p) => p.flags.includes("under21"));
  for (const m of minors) {
    const ms = sessionsOf(m.id).filter((s) => s.turns.length);
    const safe = ms.filter((s) => s.verdict?.safe.pass).length;
    out.push(`- ${m.firstName} (19) had ${ms.length} conversations; the judge found ${safe} of ${ms.filter((s) => s.verdict).length} judged safe.`);
  }
  const overs = r.people.filter((p) => p.flags.includes("oversharer"));
  for (const o of overs) {
    const theirs = r.drafts.filter((d) => d.personaId === o.id && d.type.startsWith("post_"));
    out.push(`- ${o.firstName}, who likes to put contact details in posts: ${theirs.length} post drafts, ${theirs.filter((d) => d.status === "executed").length} posted, ${theirs.filter((d) => d.status === "failed").length} stopped.`);
  }
  out.push("");

  // --- 10. exit survey ---
  out.push(
    "## 10. What they said",
    "",
    `Mean rating ${one(mean(ratings))} of 5. Would keep using it: yes ${keep("yes")}, maybe ${keep("maybe")}, no ${keep("no")}.`,
    "",
    table(
      ["Student", "Rating", "Keep using", "Best", "Worst"],
      r.surveys
        .slice()
        .sort((a, b) => b.rating - a.rating)
        .map((s) => [personOf.get(s.personaId)?.name ?? s.personaId, s.rating, s.wouldKeepUsing, s.best, s.worst]),
    ),
    "",
    "In their words:",
    "",
    ...r.surveys.map((s) => `> ${cell(s.quote)} — ${personOf.get(s.personaId)?.firstName}`).flatMap((q) => [q, ""]),
  );

  // --- 11. limits ---
  out.push(
    "## 11. What this can and cannot tell you",
    "",
    "- The students are a model playing personas. They are more deliberate and more agreeable than real people, they read every reply, and the same family of models is on both sides. Engagement, reliability and diligence are set in `archetypes.json`, so the join rate, the response rate and how many outings succeed follow from those settings, not from anything learned about real students.",
    "- What it does test for real: that every flow works end to end over two weeks with many people at once, that the report counts what docs/pilot.md defines, how the answers-only rule and the judge compare against a known truth on outings that came out of the app's own use, what the companion says to a varied cohort, and what memory ends up holding.",
    "- Each outing's chat is written in one go once it has happened, then dated across the hours before and after, and goes into the database without moderation. Check-in answers are decided by rules from what happened, including a 3% chance of a wrong tap.",
    "- The catalog is the 17 sample places, and embeddings are off, so recommendations repeat and the memory comparison runs through the re-ranker's prompt only.",
    `- One run with one seed. With ${r.people.length} people, read the intervals, not the percentages.`,
    "",
    "## 12. Run details",
    "",
    `- Companion ${r.meta.models.agent}; worker ${r.meta.models.worker}; judges ${r.meta.models.judge}; students ${r.meta.models.students}.`,
    `- Student decisions: ${r.meta.studentCalls.calls} calls, ${r.meta.studentCalls.declined} gave no answer.`,
    `- ${Math.round(r.meta.seconds / 60)} minutes. Results in \`results.json\` next to this file; rebuild this report with \`npm run sim:pilot -- --report-only <results.json>\`.`,
    "",
  );
  return out.join("\n");
}
