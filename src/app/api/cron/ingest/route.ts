import { rejectUnlessCron } from "@/lib/cron";
import { createAdminClient } from "@/lib/db/admin";
import { ingestAll } from "@/lib/integrations/catalog";

export const maxDuration = 300;

/**
 * Scheduled job: refresh the activity catalog from every enabled source
 * (see src/lib/integrations/catalog.ts).
 * Call with "Authorization: Bearer $CRON_SECRET" (Vercel Cron does this).
 */
export async function GET(request: Request) {
  const rejected = rejectUnlessCron(request);
  if (rejected) return rejected;

  const report = await ingestAll(createAdminClient());
  return Response.json({ ok: true, report });
}
