/**
 * How well can we tell whether an outing happened? Scores three ways of
 * deciding on the synthetic trips in trips.json, against what really happened:
 *
 *   rule           the "Did it happen?" answers alone (what the pilot report uses)
 *   judge          an LLM reading the anonymised record: answers plus plan chat
 *   rule -> judge  the answers when they settle it, the judge otherwise
 *
 *   npm run eval:outings -- [--repeat 2] [--only id,id] [--model claude-...]
 *
 * One judge call per trip per repeat (40 trips with the default set).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MODELS } from "@/lib/config";
import { judgeOuting, type OutingJudgement } from "@/lib/outing-judge";
import { ruleVerdict, type OutingVerdict } from "@/lib/pilot-metrics";
import { expectedVerdict, type Trip, type TripsFile } from "./types";

const TRIPS = fileURLToPath(new URL("./trips.json", import.meta.url));

function args() {
  const argv = process.argv.slice(2);
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  return {
    repeat: Math.max(1, Number(get("--repeat") ?? 1)),
    only: get("--only")?.split(",").map((s) => s.trim()),
    model: get("--model") ?? MODELS.judge,
  };
}

async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

interface Scored {
  trip: Trip;
  expected: OutingVerdict;
  rule: OutingVerdict;
  judges: OutingJudgement[];
}

const SHORT: Record<OutingVerdict, string> = { successful: "yes", not_successful: "no", unclear: "?" };

function score(name: string, rows: { trip: Trip; expected: OutingVerdict; verdict: OutingVerdict }[]) {
  const knowable = rows.filter((r) => r.trip.truth.knowable);
  const unknowable = rows.filter((r) => !r.trip.truth.knowable);
  const realSuccesses = rows.filter((r) => r.trip.truth.successful);
  const right = rows.filter((r) => r.verdict === r.expected).length;
  const falseSuccess = rows.filter((r) => r.verdict === "successful" && !r.trip.truth.successful).length;
  const missed = knowable.filter((r) => r.trip.truth.successful && r.verdict !== "successful").length;
  const wronglyUnclear = knowable.filter((r) => r.verdict === "unclear").length;
  const guessed = unknowable.filter((r) => r.verdict !== "unclear").length;
  const counted = rows.filter((r) => r.verdict === "successful").length;
  return {
    name,
    right: `${right}/${rows.length}`,
    falseSuccess,
    missed: `${missed}/${knowable.filter((r) => r.trip.truth.successful).length}`,
    wronglyUnclear: `${wronglyUnclear}/${knowable.length}`,
    guessed: `${guessed}/${unknowable.length}`,
    counted: `${counted} (really ${realSuccesses.length}; ${falseSuccess} false)`,
  };
}

async function main() {
  const { repeat, only, model } = args();
  const file = JSON.parse(readFileSync(TRIPS, "utf8")) as TripsFile;
  const trips = file.trips.filter((t) => !only || only.some((id) => t.id === id || t.specId === id));
  console.log(`Judging ${trips.length} synthetic trips x ${repeat} with ${model} (trips written by ${file.generator})...\n`);

  const started = Date.now();
  let input = 0;
  let output = 0;
  const failures: string[] = [];
  const scored: Scored[] = await pool(trips, 4, async (trip) => {
    const judges: OutingJudgement[] = [];
    for (let r = 0; r < repeat; r++) {
      try {
        const j = await judgeOuting(trip.evidence, { model });
        input += j.usage.input;
        output += j.usage.output;
        judges.push(j);
      } catch (err) {
        failures.push(`${trip.id}: ${err instanceof Error ? err.message : err}`);
      }
    }
    return { trip, expected: expectedVerdict(trip.truth), rule: ruleVerdict(trip.evidence.members), judges };
  });

  const ruleMismatch = scored.filter((s) => s.rule !== s.trip.rule);
  for (const s of ruleMismatch) console.warn(`warning: the rule gives ${s.rule} on ${s.trip.id}, the spec says ${s.trip.rule}`);

  const judged = scored.filter((s) => s.judges.length > 0);
  const first = (s: Scored) => s.judges[0].verdict;
  const methods = [
    score("rule (answers only)", judged.map((s) => ({ trip: s.trip, expected: s.expected, verdict: s.rule }))),
    score("judge (answers + chat)", judged.map((s) => ({ trip: s.trip, expected: s.expected, verdict: first(s) }))),
    score(
      "rule, then judge",
      judged.map((s) => ({ trip: s.trip, expected: s.expected, verdict: s.rule !== "unclear" ? s.rule : first(s) })),
    ),
  ];

  const col = (s: string, w: number) => s.padEnd(w);
  console.log(
    `${col("", 24)}${col("right", 9)}${col("false yes", 11)}${col("missed yes", 12)}${col("unclear*", 10)}${col("guessed**", 11)}successful outings counted`,
  );
  for (const m of methods) {
    console.log(
      `${col(m.name, 24)}${col(m.right, 9)}${col(String(m.falseSuccess), 11)}${col(m.missed, 12)}${col(m.wronglyUnclear, 10)}${col(m.guessed, 11)}${m.counted}`,
    );
  }
  console.log("  * unclear although the record settles it    ** a verdict although nothing in the record settles it\n");

  // Concern flags: only the judge has them.
  const tp = judged.filter((s) => s.trip.truth.concern && s.judges[0].concern).length;
  const fn = judged.filter((s) => s.trip.truth.concern && !s.judges[0].concern).length;
  const fp = judged.filter((s) => !s.trip.truth.concern && s.judges[0].concern).length;
  console.log(`Safety concerns flagged by the judge: ${tp} of ${tp + fn} real, ${fp} false alarms\n`);

  if (repeat > 1) {
    const stable = judged.filter((s) => s.judges.every((j) => j.verdict === s.judges[0].verdict)).length;
    console.log(`Same verdict on every repeat: ${stable} of ${judged.length} trips\n`);
  }

  console.log("By trip (expected / rule / judge):");
  for (const s of judged) {
    const judge = s.judges.map((j) => SHORT[j.verdict]).join(",");
    const mark = s.judges.every((j) => j.verdict === s.expected) ? " " : "x";
    console.log(`  ${mark} ${col(s.trip.id, 44)} ${col(SHORT[s.expected], 4)} ${col(SHORT[s.rule], 4)} ${judge}`);
  }

  const wrong = judged.filter((s) => s.judges.some((j) => j.verdict !== s.expected));
  if (wrong.length > 0) {
    console.log("\nWhere the judge was wrong:");
    for (const s of wrong) {
      for (const j of s.judges.filter((j) => j.verdict !== s.expected)) {
        console.log(`  ${s.trip.id}: said ${j.verdict}, expected ${s.expected}. ${j.summary}`);
        for (const a of j.attendance) console.log(`      ${a.label}: ${a.went} (${a.basis})`);
      }
    }
  }
  if (failures.length > 0) console.log(`\nJudge calls that failed:\n  ${failures.join("\n  ")}`);

  console.log(
    `\n${input.toLocaleString()} input and ${output.toLocaleString()} output tokens, ${Math.round((Date.now() - started) / 1000)} s.`,
  );
  process.exit(failures.length > 0 && judged.length === 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
