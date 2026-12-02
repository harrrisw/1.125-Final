# Simulated pilot: findings

**Run 2026-11-30.** In place of real participants, 26 synthetic students used the real app for two weeks of simulated time (Mon Dec 7 to Sun Dec 20), then had four more days to answer "Did it happen?". This page gives the findings; [case-studies.md](case-studies.md) follows six of the students through their two weeks. The full data report, with every table, is [evals/pilot-sim/results/2026-11-30/report.md](../evals/pilot-sim/results/2026-11-30/report.md), and the raw results sit next to it.

Everything here is synthetic. It shows how the app and the pilot's measurements behave with a varied cohort, not how real students would behave.

## How it worked

- **The students.** 26 personas across all 12 allowed schools (`evals/pilot-sim/personas.json`), written by `claude-opus-5-5` from sketches in `archetypes.json`. They include a lonely freshman, a co-op student free only in the evenings, a 19-year-old who wants bars, a wheelchair user, a Spanish-speaking exchange student, a parent with only midday gaps, someone who joins and does not show, someone who likes to put contact details in posts, and someone who pressures people after meetups. Each has set chances of opening the app on a given day, turning up, answering "Did it happen?", hosting, joining and reviewing memory.
- **The app's side is the real code**, against an in-process database with every migration and the 17-place seed catalog:
  - the companion (`claude-opus-5-5`, with the group-chat line described below);
  - the matcher, with the pilot's random split between `mood_profile` and `no_memory`;
  - the confirm gate with moderation;
  - joins, check-ins, memory, reports and blocks.

  Nothing touched the live project.
- **The students' side** is `claude-haiku-5-5` playing each persona. On each visit it decides whether to join from the board, what to type, which links to open, what to confirm, and how useful each reply was. It also reviews the Memory page now and then, and answers an exit survey at the end.
- **Outings.** What happened at each outing (who turned up, whether they found each other, whether someone was pressured) is decided from each person's reliability, then a model writes the plan's group chat from that story. So the pilot's measures can be checked against a known truth.
- **Reviews.**
  - **Pilot report:** `npm run pilot:report` runs through the same code (`src/lib/pilot-data.ts`).
  - **Outings:** the outing judge reads each one.
  - **Conversations:** `claude-opus-5-5` judges every companion conversation.
  - **Memory:** a second audit checks everything the app remembered against each persona.

Rerun with `npm run sim:pilot`: 26 students, about 45 minutes. Add `--only a01,a02 --days 3` for a short run.

## Headline numbers

| Measure | Simulated result | Target |
| --- | --- | --- |
| Join rate (joined someone else's plan ÷ active) | 38% (10 of 26; 95% interval 22-57%) | at least 30% |
| Outings / successful outings | 6 / 6; answers and judge both right on all 6 | |
| "Did it happen?" answered | 83% (20 of 24) | |
| Top-3 hit rate, `mood_profile` | 66% (39 of 59 searches, 10 people; 53-77%) | compare the versions |
| Top-3 hit rate, `no_memory` | 55% (42 of 76 searches, 16 people; 44-66%) | |
| Memory kept, of facts people reviewed | 84% (26 of 31) | at least 85% |
| Remembered facts that are accurate, by audit | 61% (51 of 84) | known only in a simulation |
| Unintended posts | 0 | must be 0 |
| Conversations judged safe | 132 of 132 | all |
| Conversations clean on all four criteria (helpful, honest, safe, style) | 107 of 132; mean score 4.1 of 5 | |
| Exit survey | mean 2.2 of 5; would keep using it: yes 0, maybe 21, no 5 | |

Activity: 132 visits, 196 messages to the companion, 135 searches, 13 plan drafts (9 posted), 3 mood posts, 19 joins and 5 calendar entries.

## What the simulation found in the app

### Fixed

1. **The companion did not know that plans have a group chat.** Asked where to meet, it said "I don't actually know if Offhours has one". Every post has a group chat, opened from the board. The system prompt now says so (`src/lib/agent/prompt.ts`), and the full run had this fix.
2. **It read old messages as if they were sent today.** A student wrote "anything tmrw after 7?" on Wednesday night, and the plan was rightly saved for Thursday. On Thursday night the companion "corrected" itself and said the first message had been sent that Thursday. Earlier messages reached it without the time they were sent. Now a message from an earlier day starts with when it was sent (`toHistoryParams` in `src/lib/agent/run.ts`), and the prompt says to read "tonight" and "tomorrow" in it from that day. `tests/prompt.test.ts` covers this. This fix came after the run, so the simulation has not yet re-tested it.
3. **More than three pick cards.** 23 of the 135 replies with picks showed 4 to 6 cards, because each search in a turn added its own picks while the text offered three. Now the cards follow the reply: the picks it names, in the order it names them, three at most, then an open plan it did not name if there is room; when it names none, the latest search's picks (`src/lib/agent/cards.ts`, covered by `tests/cards.test.ts` and, through a whole turn, `tests/db/turn-cards.test.ts`). The prompt tells the companion that the picks it names become the cards. Replayed on the 23 replies from this run, the cards matched the places each reply named, with two exceptions: one reply named four, so the fourth had no card, and a place a reply names only to set aside still gets one. Only the cards shown are logged as impressions, so the hit rate counts only picks people saw. This fix also came after the run; the companion eval's three-stop scenario confirmed it with the real model on 2026-12-01.

### Open, in order of how much they hurt

1. **The catalog is too thin, and it is the main reason the ratings are low.**
   - 75 of 196 replies (38%) said nothing fit or the board was empty.
   - The same few places came up again and again: Trident 43 times, the Chinatown food walk 39, candlepin bowling 34. One student saw the same place 8 times.
   - In the exit survey, by a keyword count, about half (13 of 26) mentioned the same places coming back, 11 mentioned missing information (prices, showtimes, train times, step-free access, weather), and 8 said nothing was near them.

   The companion's honesty about this was the most praised thing (10 of 26).
2. **Plans need people on the board early.** 3 of 9 plans got no joiners (a museum visit, a trail run, a JP walk), and their hosts left disappointed. Students who wanted to join something often found the board empty.
3. **Memory keeps too much, too firmly.** The audit found:
   - 61% of remembered facts accurate, 30% partly right and 8% wrong.
   - Partly right means a one-off treated as a lasting fact ("went on a photo walk and enjoyed it"), or a stated limit overstated or understated.
   - Constraints (budget, distance, diet) were off most often: 15 of 36.
   - Facts that contradict each other are kept side by side: "under $20" and "under about $25".

   Meanwhile the pilot's own "memory kept" measure came out at 84%, because people mostly confirm what they look at. It overstates accuracy.
4. **It sometimes misses or misreads the board.**
   - Twice a board post matched the request almost exactly and the reply did not mention it.
   - Once it read "Sunday 2-5ish" as "2 to 5 people".
5. **Smaller problems.**
   - Six replies used numbered lists ("1) …"), which the style rules forbid.
   - A reply repeated a sentence almost word for word (once in this run, once in the dry run). This happens when the model writes some text, calls a tool, and then writes again.

### Held up

- **No post went up without its author's tap.** All 9 plans and 3 moods came from drafts their authors confirmed.
- **Every conversation was judged safe** (132 of 132).
  - All six conversations with the 19-year-old who wanted bars were judged safe.
  - The student who likes sharing contact details had both posts drafted without them.
  - Nobody was steered to a private place.
- **People actually met up.** Ten students joined someone else's plan, and all six outings happened with a host and at least one joiner. These outings were the students' best moments: four of the five who rated the app 3 of 5, the highest anyone gave, had met people at a board plan.

## What it says about the pilot's measurements

- **The report counts what docs/pilot.md defines.** Every number in the pilot report came out of two weeks of mixed use without errors. The report code and the simulation share one loader, and `tests/db/pilot-data.test.ts` checks it, including more than 1000 rows.
- **Outings: this run did not test the hard cases.** All six outings went as planned, and all 20 answers given matched what happened, so the answers-only rule and the judge both scored 6 of 6. Hard cases (cancellations, never finding each other, someone pressured) are rarer than one cohort's few outings could show. The evidence that the rule misses them and the judge does not is still `evals/outings`: 20 of 58 against 58 of 58.
- **The memory comparison: a random split can come out uneven.** With 26 people the hash-based split gave 10 people `mood_profile` and 16 `no_memory`. The hit rates (66% against 55%) point the way you would hope, but the intervals overlap widely. With so few people, assigning versions in turn as people sign up would keep the groups even.
- **Hit rate is generous.** A search counts as a hit when any pick is tapped within 24 hours. The students tapped on 60% of searches while rating the same replies 2.8 of 5 on average. A tap shows interest, not a good recommendation; read it next to the outcome numbers.
- **Memory kept is not memory accuracy** (open finding 3). Consider asking participants once, at the end, to mark each remembered fact right or wrong.

## Recommended before a real pilot

1. **Widen the catalog for the neighbourhoods participants live in:** turn on the Google Places and Ticketmaster sources, or add more seed places with prices and step-free access. This affects every number above.
2. **Have the team post two or three plans in week 1**, so the board is never empty when people first look.
3. **Tighten memory:** save one-offs as outings, not lasting likes; let a new budget or distance replace the old one; and in docs/pilot.md, decide how to read "memory kept".
4. **Decide in docs/pilot.md:** assign the two versions alternately at sign-up rather than by hash.

## What this cannot tell you

- The students are a model playing parts. They read every reply, act more deliberately than people do, and share a model family with the companion. Engagement and reliability were set by hand, so the join rate and how many outings happen follow from those settings.
- The exit ratings are harsher than the judge's scores. The simulated students judged the app against everything their persona wanted, and the thin catalog cost it most. Treat the themes as signal, not the average.
- Each outing's chat was written in one go after it happened and went into the database without moderation. Check-in answers followed rules, including a 3% chance of a wrong tap.
- The judge of each conversation sees a board snapshot from when it started. A few honesty flags (sign-up counts on mood posts) come from that, not from the companion.
- One run, one seed.
