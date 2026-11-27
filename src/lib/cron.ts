/**
 * A confirmed draft is published within one request, and a request lives at
 * most 300 seconds on Vercel. One still "confirmed" after this long was cut
 * off between the person's Confirm tap and publishing (a crash, a timeout, a
 * lost connection), and nothing else will ever move it.
 */
export const STUCK_AFTER_MS = 15 * 60_000;
export const STUCK_REASON =
  "This was interrupted before it went through. Nothing was posted. Try again.";

/**
 * Guard for scheduled-job endpoints. Returns a response to send back when the
 * caller is not allowed, or null when the job may run.
 *
 * With no CRON_SECRET configured the jobs are switched off entirely, so a
 * missing secret can never be matched by a request that also sends none.
 */
export function rejectUnlessCron(request: Request): Response | null {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    return Response.json(
      { error: "Scheduled jobs are off: CRON_SECRET is not set. See .env.example." },
      { status: 503 },
    );
  }
  if (request.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  return null;
}
