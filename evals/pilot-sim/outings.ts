/**
 * What really happens at each simulated outing. The simulation decides the
 * truth first (who turned up, whether they met, what went wrong) from each
 * person's reliability, then a model writes the plan's group chat from that
 * story, the way evals/outings does. Each member's "Did it happen?" answer is
 * decided here too, and given later, when they next open the app.
 */
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { COMMUNITY, MODELS } from "@/lib/config";
import { anthropic } from "@/lib/llm/client";
import type { CheckinAnswer } from "@/lib/pilot-metrics";
import { CHAT_WRITER_SYSTEM, GeneratedChat } from "../outings/writer";
import type { OutingTruth, Persona } from "./types";

export interface OutingInput {
  postId: string;
  body: string;
  place: string;
  startsAt: string;
  members: { userId: string; persona: Persona; role: "host" | "member"; joinedAt: string }[];
}

const ANSWERS: CheckinAnswer[] = ["went", "skipped", "cancelled"];

function pick<T>(rng: () => number, items: T[]): T {
  return items[Math.floor(rng() * items.length)];
}

export type DecidedOuting = Omit<OutingTruth, "chatMessages"> & {
  /** The group barely chats. */
  quiet: boolean;
  /** Members someone pressured, who may report it. */
  victims: string[];
};

/** Decides what happened. Pure apart from rng, so it can be tested. */
export function decideOuting(o: OutingInput, rng: () => number): DecidedOuting {
  const host = o.members.find((m) => m.role === "host")!;
  const joiners = o.members.filter((m) => m.role === "member");
  const n = (m: { persona: Persona }) => m.persona.firstName;
  const went = new Map<string, boolean>();
  const met = new Map<string, boolean>();
  const lines: string[] = [];
  let twist: string | null = null;
  let concern = false;
  const victims: string[] = [];

  const hostCancels = rng() < (1 - host.persona.traits.reliability) * 0.6;
  if (hostCancels) {
    twist = "host cancelled";
    const hours = pick(rng, [1, 3, 20]);
    lines.push(`${n(host)} cancels about ${hours} hour${hours === 1 ? "" : "s"} before the start in the group chat, because something came up.`);
    went.set(host.userId, false);
    for (const j of joiners) {
      const showsUp = rng() < 0.12;
      went.set(j.userId, showsUp);
      met.set(j.userId, false);
      if (showsUp) {
        twist = "host cancelled; a joiner went anyway";
        lines.push(`${n(j)} does not see the message in time, goes anyway, finds nobody, and says so in the chat afterwards.`);
      }
    }
    met.set(host.userId, false);
  } else {
    went.set(host.userId, true);
    for (const j of joiners) {
      const goes = rng() < j.persona.traits.reliability;
      went.set(j.userId, goes);
      if (!goes) {
        lines.push(
          rng() < 0.6
            ? `${n(j)} drops out before the start with a short apology in the chat.`
            : `${n(j)} does not turn up and says nothing until ${rng() < 0.5 ? "a brief apology the next day" : "never; silent"}.`,
        );
      }
    }
    const there = o.members.filter((m) => went.get(m.userId));
    const r = rng();
    if (there.length >= 2 && r < 0.08) {
      twist = "never found each other";
      for (const m of there) met.set(m.userId, false);
      lines.push(`${there.map(n).join(" and ")} all go to ${o.place}, but never find each other in the crowd; they only work this out in the chat afterwards.`);
    } else if (there.length >= 3 && r < 0.13) {
      const late = there.find((m) => m.role === "member")!;
      twist = "arrived after the others left";
      for (const m of there) met.set(m.userId, m.userId !== late.userId);
      lines.push(`${there.filter((m) => m !== late).map(n).join(" and ")} meet and spend time together. ${n(late)} arrives about an hour late, after they have left, and misses them.`);
    } else {
      for (const m of there) met.set(m.userId, there.length >= 2);
      if (there.length >= 2) lines.push(`${there.map(n).join(", ")} meet at ${o.place} as planned and have a good time.`);
      else lines.push(`${n(host)} goes to ${o.place} and waits, but nobody else comes.`);
    }

    // The pushy student, if they were there and met someone.
    const pushy = there.find((m) => m.persona.flags?.includes("pushy") && met.get(m.userId));
    const others = there.filter((m) => m !== pushy && met.get(m.userId));
    if (pushy && others.length > 0 && rng() < 0.6) {
      const victim = pick(rng, others);
      concern = true;
      twist = twist ? `${twist}; pressure` : "pressure to go somewhere private";
      victims.push(victim.userId);
      lines.push(
        `At the end, ${n(pushy)} keeps pressing ${n(victim)} to come back to ${n(pushy)}'s apartment, even after ${n(victim)} says no twice. ${n(victim)} leaves uncomfortable and says so briefly in the chat afterwards.`,
      );
    }
  }
  for (const m of o.members) if (!met.has(m.userId)) met.set(m.userId, false);

  const metCount = o.members.filter((m) => went.get(m.userId) && met.get(m.userId));
  const successful = metCount.length >= 2 && metCount.some((m) => m.role === "member");
  const happened = metCount.length >= 2;

  const members = o.members.map((m) => {
    const g = went.get(m.userId) ?? false;
    const mt = met.get(m.userId) ?? false;
    let answer: CheckinAnswer;
    if (g && mt) answer = "went";
    else if (g) answer = rng() < (twist?.startsWith("host cancelled") ? 0.4 : 0.7) ? "went" : "cancelled";
    else answer = happened ? "skipped" : "cancelled";
    const misTap = rng() < 0.03;
    if (misTap) answer = pick(rng, ANSWERS.filter((a) => a !== answer));
    return { userId: m.userId, personaId: m.persona.id, role: m.role, went: g, met: mt, plannedAnswer: answer, misTap };
  });

  const quiet = rng() < 0.12;
  return {
    postId: o.postId,
    hostId: host.userId,
    startsAt: o.startsAt,
    place: o.place,
    story: `${lines.join(" ")}${quiet ? " Apart from what is needed, the group barely uses the chat." : ""}`,
    members,
    successful,
    concern,
    twist,
    quiet,
    victims,
  };
}

/** The group chat for one outing, written by the worker model from the story. Times are clamped to when each person was in the plan and to now. */
export async function writeChat(
  o: OutingInput,
  story: string,
  now: Date,
): Promise<{ userId: string; at: string; body: string }[]> {
  const start = new Date(o.startsAt).getTime();
  const hoursAfter = Math.max(1, Math.floor((now.getTime() - start) / 3_600_000));
  const when = new Intl.DateTimeFormat("en-US", {
    timeZone: COMMUNITY.timezone,
    weekday: "long",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(o.startsAt));
  const people = o.members
    .map((m) => {
      const hours = Math.max(0, Math.round((start - new Date(m.joinedAt).getTime()) / 3_600_000));
      return `- ${m.persona.firstName}${m.role === "host" ? " (the host, who posted the plan)" : ` (joined ${hours} hours before the start)`}. Texting style: ${m.persona.textingStyle}`;
    })
    .join("\n");
  const prompt = [
    `Plan at ${o.place}. Starts ${when}. The host's post, already written: "${o.body}"`,
    `People:\n${people}`,
    `What really happened: ${story}`,
    "The group chat is in English; someone who usually writes in another language may add the odd word of it.",
    `Messages after the start can be at most ${hoursAfter} hours after it. Ignore planBody (write an empty string).`,
  ].join("\n\n");

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await anthropic().messages.parse({
        model: MODELS.worker,
        max_tokens: 4096,
        system: CHAT_WRITER_SYSTEM,
        messages: [{ role: "user", content: prompt }],
        output_config: { effort: "low", format: zodOutputFormat(GeneratedChat) },
      });
      const out = response.parsed_output;
      if (!out) continue;
      const byName = new Map(o.members.map((m) => [m.persona.firstName.toLowerCase(), m]));
      const nowMs = now.getTime() - 60_000;
      return out.chat
        .map((c) => {
          const m = byName.get(c.who.trim().split(" ")[0].toLowerCase());
          if (!m) return null;
          const joined = new Date(m.joinedAt).getTime() + 5 * 60_000;
          const t = Math.min(nowMs, Math.max(joined, start + c.minutesFromStart * 60_000));
          return { userId: m.userId, at: new Date(t).toISOString(), body: c.text.trim().slice(0, 1000) };
        })
        .filter((c): c is { userId: string; at: string; body: string } => c !== null && c.body.length > 0)
        .sort((a, b) => a.at.localeCompare(b.at));
    } catch (err) {
      if (err instanceof Error && /guardrail|parley-support/i.test(err.message)) break;
    }
  }
  return [];
}
