import { z } from "zod";
import { requireSession } from "@/lib/auth";
import { report, ReportSchema } from "@/lib/profiles";
import { readJson } from "@/lib/http";
import { overLimit } from "@/lib/limits";

/** Report a member to the people running the pilot. Only the reporter can see the report. */
export async function POST(request: Request, ctx: RouteContext<"/api/people/[id]/report">) {
  const session = await requireSession();
  if (session instanceof Response) return session;

  const { id } = await ctx.params;
  if (!z.uuid().safeParse(id).success || id === session.user.id) {
    return Response.json({ ok: false, reason: "Unknown member." }, { status: 404 });
  }
  const parsed = ReportSchema.safeParse(await readJson(request));
  if (!parsed.success) {
    return Response.json({ ok: false, reason: parsed.error.issues[0]?.message ?? "Say briefly what happened." }, { status: 400 });
  }
  const limited = await overLimit(session.db, session.user.id, "reports");
  if (limited) return Response.json({ ok: false, reason: limited }, { status: 429 });
  if (!(await report(session.db, session.user.id, id, parsed.data))) {
    return Response.json({ ok: false, reason: "We could not find that member or message." }, { status: 404 });
  }
  return Response.json({ ok: true });
}
