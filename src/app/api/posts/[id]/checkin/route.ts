import { z } from "zod";
import { requireSession } from "@/lib/auth";
import { CHECKIN_ANSWERS, recordCheckin } from "@/lib/pilot";
import { readJson } from "@/lib/http";

const Body = z.object({ answer: z.enum(CHECKIN_ANSWERS) });

/** "Did it happen?" for a plan the person was in. The database checks membership and timing. */
export async function POST(request: Request, ctx: RouteContext<"/api/posts/[id]/checkin">) {
  const session = await requireSession();
  if (session instanceof Response) return session;

  const { id } = await ctx.params;
  if (!z.uuid().safeParse(id).success) {
    return Response.json({ ok: false, reason: "Unknown plan." }, { status: 400 });
  }
  const parsed = Body.safeParse(await readJson(request));
  if (!parsed.success) {
    return Response.json({ ok: false, reason: "Pick one of the answers." }, { status: 400 });
  }

  const result = await recordCheckin(session.db, id, parsed.data.answer);
  return result.ok
    ? Response.json({ ok: true })
    : Response.json({ ok: false, reason: result.reason }, { status: result.status });
}
