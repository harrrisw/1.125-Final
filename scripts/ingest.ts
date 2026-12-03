/**
 * Refreshes the activity catalog from every enabled source, the same job the
 * daily cron runs (src/lib/integrations/catalog.ts).
 *   npm run ingest                      fetch and write
 *   npm run ingest -- --dry-run         fetch and count, write nothing
 *   npm run ingest -- --only=campus,osm only these sources
 * Writing needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local.
 */
import { createAdminClient } from "@/lib/db/admin";
import { ingestAll } from "@/lib/integrations/catalog";

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const only = args.find((a) => a.startsWith("--only="))?.slice("--only=".length).split(",").filter(Boolean);

  const report = await ingestAll(dryRun ? null : createAdminClient(), { dryRun, only });
  console.log(dryRun ? "Dry run, nothing written:" : "Catalog refreshed:");
  for (const [source, result] of Object.entries(report)) console.log(`  ${source}: ${result}`);
  if (Object.values(report).some((r) => typeof r === "string" && r.startsWith("failed"))) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
