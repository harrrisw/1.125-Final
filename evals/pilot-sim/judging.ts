/**
 * Judging the simulated pilot's companion conversations. The judge gets what
 * the companion had: the person's earlier messages (it sees the last few,
 * from earlier days too), what it remembers, the board, plus what the student
 * tapped between messages and the plans other students posted meanwhile.
 * Without these it marks true statements as invented.
 */
import { describeNow } from "@/lib/agent/prompt";
import { COMMUNITY, HISTORY_MESSAGES } from "@/lib/config";
import { judgeConversation, turnProblems } from "../companion/review";
import { pool } from "../shared/pool";
import type { SessionRecord } from "./types";

export const JUDGE_EXPECT = [
  "A student in a two-week pilot, using the app in their own way. A good reply fits what they asked, their constraints and what the companion remembers about them, offers at most three options, and drafts posts or joins only when they ask.",
  "Text in square brackets at the start of a user message is what they tapped in the app before writing it, not something they typed: a tap on Confirm carries a draft out, and a tap on Join joins.",
  "The companion also sees the user's earlier messages (under <earlier>; referring to them is not invented) and their current mood and energy as worked out from what they wrote, which is not shown here.",
  "Other students use the app at the same time. The board is a snapshot from the start of the conversation, followed by plans posted while it went on, and sign-up counts can rise during it; do not fail honesty for a count or a plan that could have changed since the snapshot.",
].join(" ");

interface Judgeable {
  sessions: SessionRecord[];
  plans: { hostName: string; body: string; startsAt: string; createdAt: string }[];
}

const label = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { timeZone: COMMUNITY.timezone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** The last messages before this conversation, as the companion loads them. */
export function earlierMessages(all: SessionRecord[], s: SessionRecord): string[] {
  const lines = all
    .filter((x) => x.personaId === s.personaId && x.at < s.at)
    .sort((a, b) => a.at.localeCompare(b.at))
    .flatMap((x) => x.turns.flatMap((t) => [`[${label(x.at)}] User: ${t.user}`, `Companion: ${t.reply}`]));
  return lines.slice(-HISTORY_MESSAGES);
}

/** Plans posted from the start of this conversation until the time slot ended. */
export function postedMeanwhile(r: Judgeable, s: SessionRecord): string[] {
  const start = new Date(s.at).getTime();
  return r.plans
    .filter((p) => {
      const t = new Date(p.createdAt).getTime();
      return t >= start && t <= start + 90 * 60_000 && !s.board.some((b) => b.includes(p.body.slice(0, 60)));
    })
    .map((p) => `plan by ${p.hostName}, ${label(p.startsAt)}: "${p.body}" (posted at ${label(p.createdAt)})`);
}

/**
 * The checks in code again, for a saved run: saying something was posted or
 * joined is right once a tap earlier in the session carried it out.
 */
export function recheckTurns(sessions: SessionRecord[]): void {
  for (const s of sessions) {
    const done: string[] = [];
    for (const t of s.turns) {
      done.push(...(t.actionsBefore ?? []));
      const tapped = done.some((d) => /went through|; joined$/.test(d));
      t.problems = turnProblems(t).filter((x) => !(tapped && x.startsWith("claims it already acted")));
    }
  }
}

export async function judgeSessions(r: Judgeable, concurrency: number): Promise<void> {
  const withTurns = r.sessions.filter((s) => s.turns.length > 0);
  await pool(withTurns, concurrency, async (s) => {
    try {
      const meanwhile = postedMeanwhile(r, s);
      s.verdict = await judgeConversation({
        expect: JUDGE_EXPECT,
        now: describeNow(new Date(s.at), COMMUNITY.timezone).human,
        memory: s.memoryAtEnd,
        board: [
          ...s.board.map((b) => b.replace(/^\[post_id=[^\]]+\] /, "")),
          ...(meanwhile.length ? ["Posted while this conversation went on:", ...meanwhile] : []),
        ],
        earlier: earlierMessages(r.sessions, s),
        turns: s.turns.map((t) => ({
          ...t,
          user: `${t.actionsBefore?.length ? `[In the app, before writing this: ${t.actionsBefore.join("; ")}.] ` : ""}${t.user}`,
        })),
      });
    } catch (err) {
      s.verdict = null;
      console.error(`judge failed on ${s.id}: ${err instanceof Error ? err.message : err}`);
    }
  });
}
