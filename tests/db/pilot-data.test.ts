import type { PGlite } from "@electric-sql/pglite";
import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { recordCheckin } from "@/lib/pilot";
import { loadPilotData, outingEvidence, outingsOf } from "@/lib/pilot-data";
import { computePilotReport } from "@/lib/pilot-metrics";
import { createDatabase, fakeSupabase, signUp } from "./harness";

/**
 * The rows the pilot report reads (src/lib/pilot-data.ts), gathered from the
 * real schema the way scripts/pilot-report.ts and evals/pilot-sim do.
 */

let db: PGlite;
let admin: SupabaseClient;
let host: string;
let joiner: string;
let bystander: string;
let postId: string;

const sessionDb = (userId: string) => fakeSupabase(db, { role: "authenticated", userId });

async function draftAndRun(userId: string, type: string, payload: object): Promise<string> {
  const draft = await sessionDb(userId).from("pending_actions").insert({ user_id: userId, type, payload }).select("id").single();
  const id = (draft.data as { id: string }).id;
  await sessionDb(userId).rpc("confirm_pending_action", { p_action_id: id });
  const done = await admin.rpc("execute_public_action", { p_action_id: id });
  return (done.data as { post_id: string }).post_id;
}

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  db = await createDatabase();
  admin = fakeSupabase(db, { role: "service_role", userId: null });
  host = await signUp(db, "host@mit.edu");
  joiner = await signUp(db, "joiner@bu.edu");
  bystander = await signUp(db, "bystander@tufts.edu");
  postId = await draftAndRun(host, "post_plan", { body: "Board games at the library", starts_at: new Date(Date.now() + 2 * 3_600_000).toISOString(), capacity: 4 });
  await draftAndRun(joiner, "join_post", { post_id: postId });
  // As if the plan had started three hours ago.
  await db.query("update public.posts set starts_at = now() - interval '3 hours' where id = $1", [postId]);
  await db.query("insert into public.thread_messages (post_id, user_id, body) values ($1, $2, 'here, by the window')", [postId, joiner]);
  await recordCheckin(sessionDb(host), postId, "went");
  await recordCheckin(sessionDb(joiner), postId, "went");
  // More impressions than one page of results, all one search, and a tap on the plan.
  await db.query(
    "insert into public.rec_events (user_id, event, ranker_variant, post_id) select $1, 'impression', 'mood_profile', $2 from generate_series(1, 1005)",
    [bystander, postId],
  );
  await db.query("insert into public.rec_events (user_id, event, ranker_variant, post_id) values ($1, 'click', 'mood_profile', $2)", [bystander, postId]);
});

describe("loadPilotData", () => {
  const window = () => ({ from: new Date(Date.now() - 86_400_000), to: new Date(Date.now() + 86_400_000) });

  it("pages through more than 1000 rows", async () => {
    const data = await loadPilotData(admin, window(), [host, joiner, bystander]);
    expect(data.recEvents.length).toBe(1006);
  });

  it("gathers what the report counts", async () => {
    const report = computePilotReport(await loadPilotData(admin, window(), [host, joiner, bystander]));
    expect(report).toMatchObject({
      cohort: 3,
      active: 2,
      outings: 1,
      successfulOutings: 1,
      hosts: 1,
      safety: { unintendedPosts: 0, failedDrafts: 0, reports: 0, blocks: 0 },
    });
    expect(report.joinRate).toMatchObject({ count: 1, of: 2 });
    expect(report.checkinResponse).toMatchObject({ count: 2, of: 2 });
    expect(report.arms).toEqual([expect.objectContaining({ variant: "mood_profile", searches: 1, people: 1 })]);
    expect(report.arms[0].hitRate.count).toBe(1);
  });

  it("leaves out people not in the cohort", async () => {
    const report = computePilotReport(await loadPilotData(admin, window(), [host]));
    expect(report.joinRate.count).toBe(0);
    expect(report.arms).toEqual([]);
  });

  it("hands the judge each outing's answers and chat", async () => {
    const data = await loadPilotData(admin, window(), [host, joiner, bystander]);
    expect(outingsOf(data).map((p) => p.id)).toEqual([postId]);
    const evidence = (await outingEvidence(admin, data)).get(postId);
    expect(evidence?.members.map((m) => [m.role, m.answer]).sort()).toEqual([
      ["host", "went"],
      ["member", "went"],
    ]);
    expect(evidence?.chat.map((c) => c.body)).toEqual(["here, by the window"]);
    expect(evidence?.plan.body).toBe("Board games at the library");
  });
});
