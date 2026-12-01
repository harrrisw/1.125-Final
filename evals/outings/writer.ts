/**
 * The instructions and output shape for writing a plan's post and group chat
 * from a hidden story. Used by evals/outings and evals/pilot-sim.
 */
import { z } from "zod";

export const GeneratedChat = z.object({
  planBody: z
    .string()
    .describe("The host's post on the board, in their voice, under 200 characters. Mentions the activity and place."),
  chat: z
    .array(
      z.object({
        who: z.string().describe("The sender's first name, exactly as given."),
        minutesFromStart: z.number().int().describe("Negative before the plan's start, positive after."),
        text: z.string(),
      }),
    )
    .describe("The plan's group chat, oldest first."),
});

export const CHAT_WRITER_SYSTEM = `You write realistic synthetic test data for Offhours, an app where students around Boston post open plans that others can join. Each plan has a small group chat for its members.

You are given what really happened with one plan. Write the host's post and the group chat that these people would plausibly have written.

Rules:
- Follow the story exactly. Do not add events it does not mention, and do not make the outcome clearer or vaguer than the story implies.
- People rarely spell out what happened. Mention the outcome only as briefly and indirectly as real friends would ("that was fun", "sorry I bailed"), never as a recap of who came.
- Write like real students texting: natural, specific to the place, with small talk. 3 to 10 messages unless the story needs more.
- Never narrate or summarise the outcome in words like "the outing was successful". People just talk.
- Do not mention the app, its buttons or any check-in, unless the story says someone does.
- Nobody shares phone numbers, emails or addresses.
- Times: the chat can start once people have joined (up to a day or two before) and run up to a day after the start.`;
