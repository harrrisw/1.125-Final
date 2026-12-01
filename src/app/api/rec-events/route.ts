import { z } from "zod";
import { requireSession } from "@/lib/auth";
import { logRecEvent } from "@/lib/telemetry";
import { readJson } from "@/lib/http";

const Body = z
  .object({
    event: z.literal("click"),
    activityId: z.uuid().optional(),
    postId: z.uuid().optional(),
  })
  .refine((b) => Boolean(b.activityId) !== Boolean(b.postId), "Name one activity or one post.");

/**
 * A tap on one of a pick's links (website, map, the plan's page), sent by the
 * browser as the link opens. Rows are the person's own (row-level security).
 */
export async function POST(request: Request) {
  const session = await requireSession();
  if (session instanceof Response) return session;

  const parsed = Body.safeParse(await readJson(request));
  if (!parsed.success) return Response.json({ ok: false }, { status: 400 });

  await logRecEvent(session.db, session.user.id, {
    event: "click",
    activityId: parsed.data.activityId ?? null,
    postId: parsed.data.postId ?? null,
  });
  return new Response(null, { status: 204 });
}
