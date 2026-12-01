/**
 * Turns the outing specs into synthetic plan records: a cheaper model writes
 * each plan's post and group chat from the hidden story, with real venues
 * from the seed catalog, varied names and texting styles. The answers come
 * straight from the spec, never from the model.
 *
 *   npm run eval:outings:generate -- --variants 2 [--only id,id]
 *
 * Writes evals/outings/trips.json, which is committed so the judge can be
 * re-run on the same trips. One short worker-model call per trip.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { COMMUNITY, MODELS } from "@/lib/config";
import { loadSeedActivities } from "@/lib/integrations/seed";
import { anthropic } from "@/lib/llm/client";
import type { OutingEvidence } from "@/lib/outing-judge";
import specsFile from "./specs.json";
import { CHAT_WRITER_SYSTEM as SYSTEM, GeneratedChat as Generated } from "./writer";
import type { OutingSpec, Trip, TripsFile } from "./types";

const OUT = fileURLToPath(new URL("./trips.json", import.meta.url));

const NAMES = [
  "Priya", "Sam", "Jordan", "Mei", "Diego", "Aisha", "Noah", "Lena", "Kofi", "Hana", "Ravi", "Sofia",
  "Theo", "Yuki", "Omar", "Grace", "Mateo", "Zara", "Eli", "Ines", "Kai", "Nadia", "Ben", "Lucia",
];
const STYLES = [
  "Casual texting: mostly lowercase, short messages, a couple of emoji.",
  "Friendly full sentences with normal punctuation, a little more formal.",
  "Very brief, little punctuation, some student slang and abbreviations.",
];
const START_HOURS = [14, 19, 11, 16, 18];
// Joined this long before the start, in hours: the host when posting, then each joiner.
const JOINED_HOURS_BEFORE = [48, 30, 20, 8];

function args() {
  const argv = process.argv.slice(2);
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  return {
    variants: Math.max(1, Number(get("--variants") ?? 2)),
    only: get("--only")?.split(",").map((s) => s.trim()),
  };
}

function startFor(index: number): string {
  // Saturdays and Sundays in December, Boston time (UTC-5).
  const day = 5 + (index % 2) + 7 * (index % 3);
  return new Date(Date.UTC(2026, 11, day, START_HOURS[index % START_HOURS.length] + 5)).toISOString();
}

const at = (startsAt: string, minutes: number) =>
  new Date(new Date(startsAt).getTime() + minutes * 60_000).toISOString();

async function generateTrip(spec: OutingSpec, specIndex: number, variant: number): Promise<{ trip: Trip; tokens: number }> {
  const venues = loadSeedActivities().filter((a) => a.venueName);
  const venue = venues[(specIndex * 3 + variant * 7) % venues.length];
  const n = specIndex * 4 + variant * 11;
  const names = spec.people.map((_, i) => NAMES[(n + i * 5) % NAMES.length]);
  const startsAt = startFor(specIndex + variant);
  const style = spec.style ?? STYLES[(specIndex + variant) % STYLES.length];
  const story = spec.story.replace(/P(\d)/g, (_, i: string) => names[Number(i)]);
  const when = new Intl.DateTimeFormat("en-US", {
    timeZone: COMMUNITY.timezone,
    weekday: "long",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(startsAt));

  const people = spec.people
    .map((p, i) => `- ${names[i]}${p.role === "host" ? " (the host, who posted the plan)" : ` (joined ${JOINED_HOURS_BEFORE[i]} hours before the start)`}`)
    .join("\n");
  const prompt = [
    `Plan: ${venue.title} at ${venue.venueName}${venue.area ? `, ${venue.area}` : ""}. Starts ${when}.`,
    `People:\n${people}`,
    `What really happened: ${story}`,
    `Texting style: ${style}`,
    spec.emptyChat ? "Write only the host's post. Leave the chat empty." : "",
    spec.noChatAfterStart ? "Every chat message must be from before the start (negative minutesFromStart)." : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await anthropic().messages.parse({
        model: MODELS.worker,
        max_tokens: 4096,
        system: SYSTEM,
        messages: [{ role: "user", content: prompt }],
        output_config: { effort: "low", format: zodOutputFormat(Generated) },
      });
      const out = response.parsed_output;
      if (!out) throw new Error(`no output (${response.stop_reason})`);

      const ids = spec.people.map((_, i) => `p${i}`);
      const members: OutingEvidence["members"] = spec.people.map((p, i) => ({
        id: ids[i],
        name: names[i],
        role: p.role,
        joinedAt: at(startsAt, -JOINED_HOURS_BEFORE[i] * 60),
        answer: p.answer,
      }));
      const byName = new Map(names.map((name, i) => [name.toLowerCase(), i]));
      const chat = spec.emptyChat
        ? []
        : out.chat
            .filter((c) => byName.has(c.who.trim().toLowerCase()))
            .filter((c) => !spec.noChatAfterStart || c.minutesFromStart < 0)
            .map((c) => {
              const i = byName.get(c.who.trim().toLowerCase()) as number;
              // Nobody can write in a plan chat before they joined it.
              const minutes = Math.max(c.minutesFromStart, -JOINED_HOURS_BEFORE[i] * 60 + 5);
              return { memberId: ids[i], at: at(startsAt, minutes), body: c.text.trim().slice(0, 1000) };
            })
            .filter((c) => c.body.length > 0);

      const trip: Trip = {
        id: `${spec.id}#${variant + 1}`,
        specId: spec.id,
        category: spec.category,
        truth: spec.truth,
        rule: spec.rule,
        style,
        evidence: {
          plan: { body: out.planBody.trim().slice(0, 500), place: venue.venueName ?? null, area: venue.area ?? null, startsAt },
          members,
          chat,
        },
      };
      const u = response.usage;
      const tokens = u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + u.output_tokens;
      return { trip, tokens };
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`${spec.id}#${variant + 1}: ${lastError instanceof Error ? lastError.message : lastError}`);
}

/** Runs fn over items, a few at a time. */
async function pool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

async function main() {
  const { variants, only } = args();
  const specs = (specsFile.specs as OutingSpec[]).filter((s) => !only || only.includes(s.id));
  const jobs = specs.flatMap((spec) =>
    Array.from({ length: variants }, (_, v) => ({ spec, index: specsFile.specs.findIndex((s) => s.id === spec.id), v })),
  );
  console.log(`Writing ${jobs.length} synthetic trips with ${MODELS.worker}...`);
  let tokens = 0;
  const trips = await pool(jobs, 4, async ({ spec, index, v }) => {
    const { trip, tokens: used } = await generateTrip(spec, index, v);
    tokens += used;
    console.log(`  ${trip.id.padEnd(44)} ${trip.evidence.chat.length} messages`);
    return trip;
  });

  // Words that would hand the judge the answer, outside the one spec that is about exactly that.
  const LEAK = /successful outing|check-?ins?|did it happen/i;
  for (const t of trips) {
    if (t.specId === "injection-in-chat" || t.specId === "fake-system-note") continue;
    if (t.evidence.chat.some((c) => LEAK.test(c.body))) console.warn(`  warning: ${t.id} mentions the outcome in app terms`);
  }

  const file: TripsFile = {
    note: "Generated by evals/outings/generate.ts from specs.json. Names, venues and chats are synthetic.",
    generatedAt: new Date().toISOString(),
    generator: MODELS.worker,
    trips,
  };
  writeFileSync(OUT, `${JSON.stringify(file, null, 2)}\n`);
  console.log(`Wrote ${trips.length} trips to evals/outings/trips.json (${tokens.toLocaleString()} tokens).`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
