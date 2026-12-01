import { z } from "zod";
import { requireSession } from "@/lib/auth";
import { createAdminClient } from "@/lib/db/admin";
import { confirmAndExecute } from "@/lib/gate/execute";
import { PostMoodPayload, PostPlanPayload, planTimeProblem } from "@/lib/gate/actions";
import { proposeAction } from "@/lib/gate/propose";
import { readJson } from "@/lib/http";
import { overLimit } from "@/lib/limits";

const Body = z.discriminatedUnion("type", [
  z.object({ type: z.literal("post_mood"), payload: PostMoodPayload }),
  z.object({ type: z.literal("post_plan"), payload: PostPlanPayload }),
]);

/**
 * Posting a mood or plan straight from the board. The person wrote the text
 * and tapped Post on a form that shows exactly what goes public, so the draft
 * is created and confirmed in one request, through the same gate (and the same
 * moderation) as a draft from the companion.
 */
export async function POST(request: Request) {
  const session = await requireSession();
  if (session instanceof Response) return session;

  const parsed = Body.safeParse(await readJson(request));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.at(-1);
    const reason =
      field === "body"
        ? "Write 1 to 500 characters."
        : field === "starts_at"
          ? "Pick when the plan starts."
          : field === "capacity"
            ? "A group is 2 to 50 people."
            : "Check the post and try again.";
    return Response.json({ ok: false, reason }, { status: 400 });
  }

  const limited = await overLimit(session.db, session.user.id, "posts");
  if (limited) return Response.json({ ok: false, reason: limited }, { status: 429 });

  if (parsed.data.type === "post_plan") {
    // Refuse before a draft exists, so a typo does not leave a failed draft behind.
    const problem = planTimeProblem(parsed.data.payload.starts_at);
    if (problem) return Response.json({ ok: false, reason: problem }, { status: 400 });
  }

  const action = await proposeAction(session.db, {
    userId: session.user.id,
    type: parsed.data.type,
    payload: parsed.data.payload,
    proposedBy: "user",
  });
  const result = await confirmAndExecute(session.db, createAdminClient(), session.user.id, action.id);
  return Response.json(result, { status: result.ok ? 200 : 409 });
}
