/**
 * The pilot's numbers, as defined in docs/pilot.md.
 *   npm run pilot:report -- --from 2026-12-01 --to 2026-12-14
 *
 * Dates are Boston calendar days, both included. Needs NEXT_PUBLIC_SUPABASE_URL
 * and SUPABASE_SERVICE_ROLE_KEY in .env.local. Set PILOT_EXCLUDE_EMAILS to the
 * team's and test accounts (comma-separated) so they are not counted.
 *
 * Prints counts only: no names, emails, messages or post text.
 *
 * --judge also asks the LLM judge (src/lib/outing-judge.ts) about each outing,
 * from its answers and its plan chat, anonymised. That sends plan chats to
 * Claude, so use it only if the pilot's consent text says so (docs/pilot.md).
 * It prints counts, plus the ids of outings where someone described feeling
 * unsafe, so the team can look at those.
 *
 * The rows are gathered by src/lib/pilot-data.ts, which evals/pilot-sim also
 * runs against its simulated pilot.
 */
import { createAdminClient } from "@/lib/db/admin";
import { formatJudgedOutings, judgeOutings, loadPilotData } from "@/lib/pilot-data";
import { computePilotReport, formatPilotReport } from "@/lib/pilot-metrics";
import { addDays, parseDate, zonedTime } from "@/lib/when";

function argument(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const first = parseDate(argument("from"));
  const last = parseDate(argument("to"));
  if (!first || !last) {
    throw new Error("Usage: npm run pilot:report -- --from YYYY-MM-DD --to YYYY-MM-DD (Boston dates, both included)");
  }
  const window = { from: zonedTime(first, 0), to: zonedTime(addDays(last, 1), 0) };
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

  const data = await loadPilotData(db, window, cohort);
  console.log(formatPilotReport(computePilotReport(data), window));
  if (process.argv.includes("--judge")) console.log(`\n${formatJudgedOutings(await judgeOutings(db, data))}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
