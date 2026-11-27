import { rejectUnlessCron, STUCK_AFTER_MS, STUCK_REASON } from "@/lib/cron";
import { createAdminClient } from "@/lib/db/admin";

/**
 * Scheduled job: retire moods and plans that have run out, drafts nobody
 * confirmed, and confirmed drafts that were interrupted before publishing.
 * Reads already ignore expired rows; this keeps the tables tidy and makes
 * every draft end in a final state. Call with "Authorization: Bearer $CRON_SECRET".
 */
export async function GET(request: Request) {
  const rejected = rejectUnlessCron(request);
  if (rejected) return rejected;

  const adminDb = createAdminClient();
  const now = new Date().toISOString();

  const posts = await adminDb
    .from("posts")
    .update({ status: "expired" })
    .eq("status", "published")
    .lt("expires_at", now)
    .select("id");
  const drafts = await adminDb
    .from("pending_actions")
    .update({ status: "expired" })
    .eq("status", "proposed")
    .lt("expires_at", now)
    .select("id");
  const stuck = await adminDb
    .from("pending_actions")
    .update({ status: "failed", result: { reason: STUCK_REASON } })
    .eq("status", "confirmed")
    .lt("confirmed_at", new Date(Date.now() - STUCK_AFTER_MS).toISOString())
    .select("id");

  if (posts.error || drafts.error || stuck.error) {
    console.error("expire failed", posts.error?.message, drafts.error?.message, stuck.error?.message);
    return Response.json({ ok: false }, { status: 500 });
  }
  return Response.json({
    ok: true,
    expiredPosts: posts.data.length,
    expiredDrafts: drafts.data.length,
    interruptedDrafts: stuck.data.length,
  });
}
