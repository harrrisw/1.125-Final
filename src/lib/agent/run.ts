import type Anthropic from "@anthropic-ai/sdk";
import type { SupabaseClient } from "@supabase/supabase-js";
import { choosePicks, type PickCard } from "@/lib/agent/cards";
import { buildTurnContext, SYSTEM_PROMPT } from "@/lib/agent/prompt";
import { buildAgentTools, newWebState, type ToolContext } from "@/lib/agent/tools";
import { insertMessage, loadMessages, loadRecentDrafts } from "@/lib/chat/store";
import { COMMUNITY, HISTORY_MESSAGES, MODELS, RECALL_LIMIT } from "@/lib/config";
import { listSavedPlans } from "@/lib/itineraries";
import { anthropic, messageThreadParams, refusalFallbackParams } from "@/lib/llm/client";
import { addFacts, dedupeFacts, listMemory, recall } from "@/lib/memory/profile";
import { hasSignal, loadState, mergeState, saveState } from "@/lib/memory/state";
import { logRecEvents } from "@/lib/telemetry";
import type { Card, ChatMessage, CurrentState, TurnEvent } from "@/lib/types";
import { extractTurn } from "@/lib/understand/extract";
import { localToday } from "@/lib/when";

const sentAt = (iso: string) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: COMMUNITY.timezone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso));

/**
 * One chat turn: Understand -> Remember -> Recall -> Agent (Match, Offer).
 * "Act" is not here on purpose. It lives behind the confirm endpoint.
 */

export interface RunTurnInput {
  /** Session client for the signed-in user. The agent never gets anything stronger. */
  db: SupabaseClient;
  userId: string;
  text: string;
  emit: (event: TurnEvent) => void;
}

// Room for a search, a couple of pages and the forecast on top of the picks.
const MAX_AGENT_ITERATIONS = 10;

export const REFUSAL_REPLY =
  "I can't help with that one. If someone here has made you uncomfortable, you can block or report them from their profile. Otherwise, want some ideas for what to do with your free time?";
export const LOST_REPLY = "I got a bit lost there. Could you say that again?";
// MIT Parley's guardrail answers a blocked request with its own notice, naming its support address.
const GATEWAY_NOTICE = /content moderation guardrails|parley-support@/i;

/**
 * The reply to show and save, given what streamed. A declined request gets
 * the app's own words: the model's refusal, or a gateway's notice, would
 * otherwise reach the user as is (evals/companion found Parley's).
 */
export function settleReply(reply: string, stopReason: string | null): string {
  if (stopReason === "refusal" || GATEWAY_NOTICE.test(reply)) return REFUSAL_REPLY;
  if (reply.trim() === "") return LOST_REPLY;
  return reply;
}

/**
 * Prior turns as plain text. The API needs the first message to be from the
 * user. A user message from an earlier day starts with when it was sent, so
 * "tonight" or "tomorrow" in it is read from that day (evals/pilot-sim found
 * the companion reading last night's "tomorrow" as today's).
 */
export function toHistoryParams(history: ChatMessage[], now = new Date()): Anthropic.Beta.BetaMessageParam[] {
  const today = localToday(now);
  const params: Anthropic.Beta.BetaMessageParam[] = history
    .filter((m) => m.content.trim().length > 0)
    .map((m) => ({
      role: m.role,
      content:
        m.role === "user" && localToday(new Date(m.createdAt)) !== today
          ? `[sent ${sentAt(m.createdAt)}] ${m.content}`
          : m.content,
    }));
  while (params.length > 0 && params[0].role !== "user") params.shift();
  return params;
}

/**
 * Understand + Remember. A failure here must not sink the turn: the user still
 * gets a reply, the agent just works from what was already known.
 */
async function understandAndRemember(
  db: SupabaseClient,
  userId: string,
  text: string,
  messageId: string,
  history: ChatMessage[],
  now: Date,
): Promise<{ state: CurrentState | null; noted: Card[] }> {
  const previous = await loadState(db, userId, now);
  try {
    const known = await listMemory(db, userId);
    const extraction = await extractTurn({
      message: text,
      recent: history.slice(-4).map((m) => ({ role: m.role, content: m.content })),
      knownFacts: known.map((m) => `[${m.kind}] ${m.content}`),
    });

    const state = mergeState(previous, extraction.state, now);
    if (state && hasSignal(extraction.state)) {
      await saveState(db, userId, state, messageId);
    }

    const added = await addFacts(db, userId, dedupeFacts(extraction.facts, known), messageId);
    const noted: Card[] = added.map((m) => ({
      type: "noted",
      memoryId: m.id,
      kind: m.kind,
      content: m.content,
    }));
    return { state, noted };
  } catch (err) {
    console.error("understand step failed; continuing with existing memory", err);
    return { state: previous, noted: [] };
  }
}

export async function runTurn({ db, userId, text, emit }: RunTurnInput): Promise<void> {
  const now = new Date();

  const userMessage = await insertMessage(db, userId, "user", text);
  const history = (await loadMessages(db, userId, HISTORY_MESSAGES + 1)).filter(
    (m) => m.id !== userMessage.id,
  );

  const { state, noted } = await understandAndRemember(db, userId, text, userMessage.id, history, now);
  if (noted.length > 0) emit({ type: "cards", cards: noted });

  const [memories, drafts, plans] = await Promise.all([
    recall(db, userId, text, RECALL_LIMIT),
    loadRecentDrafts(db, userId),
    // Saved plans are an extra: a turn still works if they cannot be loaded.
    // undefined (not []) then, so the context does not claim there are none.
    listSavedPlans(db, userId, 5).catch((err) => {
      console.error("could not load saved plans for context", err instanceof Error ? err.message : err);
      return undefined;
    }),
  ]);

  const ctx: ToolContext = {
    db,
    userId,
    sourceMessageId: userMessage.id,
    memories: memories.map((m) => `[${m.kind}] ${m.content}`),
    cards: [],
    impressions: new Map(),
    now,
    // Addresses already in the conversation may be opened again, and so may
    // any page of a venue offered recently (src/lib/web/allowed.ts).
    web: newWebState(
      [text, ...history.map((m) => m.content), ...history.flatMap((m) => m.cards.flatMap((c) => (c.type === "source" ? [c.url] : [])))],
      history.flatMap((m) => m.cards.flatMap((c) => (c.type === "pick" ? [c.url] : []))),
    ),
  };

  const runner = anthropic().beta.messages.toolRunner({
    model: MODELS.agent,
    max_tokens: 16000,
    ...messageThreadParams(),
    ...refusalFallbackParams(),
    output_config: { effort: "medium" },
    system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
    tools: buildAgentTools(ctx),
    messages: [
      ...toHistoryParams(history, now),
      {
        role: "user",
        content: `${buildTurnContext({ now, state, memories, history, drafts, plans })}\n\n${text}`,
      },
    ],
    stream: true,
    max_iterations: MAX_AGENT_ITERATIONS,
  });

  let reply = "";
  let cardsSent = 0;
  let stopReason: string | null = null;

  // Pick cards wait for the finished reply, which decides which of them to show.
  const flushCards = () => {
    const fresh = ctx.cards.slice(cardsSent).filter((c) => c.type !== "pick");
    cardsSent = ctx.cards.length;
    if (fresh.length > 0) emit({ type: "cards", cards: fresh });
  };
  const say = (delta: string) => {
    reply += delta;
    emit({ type: "text", delta });
  };

  // Each iteration is one model response. Tools from the previous response run
  // before the next one starts, so their cards are ready to flush here.
  for await (const stream of runner) {
    flushCards();
    let started = false;
    stream.on("text", (delta) => {
      if (!started && reply !== "") say("\n\n");
      started = true;
      say(delta);
    });
    const message = await stream.finalMessage();
    stopReason = message.stop_reason;
  }
  flushCards();

  const settled = settleReply(reply, stopReason);
  if (reply.trim() === "") say(settled);
  else if (settled !== reply) {
    reply = settled;
    emit({ type: "replace", text: reply });
  }

  const picks = choosePicks(
    ctx.cards.filter((c): c is PickCard => c.type === "pick"),
    reply,
  );
  if (picks.length > 0) emit({ type: "cards", cards: picks });
  await logRecEvents(db, userId, picks.flatMap((c) => ctx.impressions.get(c.candidateId) ?? []));

  const cards = [...noted, ...ctx.cards.filter((c) => c.type !== "pick"), ...picks];
  const saved = await insertMessage(db, userId, "assistant", reply, cards);
  emit({ type: "done", messageId: saved.id });
}
