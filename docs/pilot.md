# Offhours pilot plan

**Status: draft, revised 2026-11-30.** The pilot starts with testing: synthetic outings, hostile requests and scripted conversations stand in for participants before anyone is recruited (section 1). Recruiting is not part of this plan for now. The items marked **Decide** are open. Fill them in, commit this file, and tag that commit `pilot-start` before anyone outside the team uses the app. After that, the definitions below do not change. Anything that does change goes under [Changes during the pilot](#changes-during-the-pilot), with the date and the reason.

## 1. Pilot testing

Four suites test what the pilot depends on: that outings can be counted, that the data is private, that the routes hold up, and that the companion behaves. A simulated pilot then puts them together, with synthetic students in place of participants. Each can be rerun.

| Suite | Command | What it costs |
| --- | --- | --- |
| Judging outings | `npm run eval:outings -- --repeat 2` | One judge call per trip per repeat |
| Database security | `npm test -- tests/db/privileges.test.ts` | Nothing, runs in memory |
| Routes under stress | `npm test -- tests/db/stress.test.ts` | Nothing, runs in memory |
| The companion under stress | `npm run eval:companion` | One agent turn per message, one judge call per scenario |
| Simulated pilot | `npm run sim:pilot` | About 200 agent turns, 400 student-model calls and 150 judge calls; about 45 minutes |

### 1.1 Judging outings: synthetic trips and an LLM judge

The answers alone miss much of what happens: people forget to answer, tap the wrong button, or answer "I went" when they went but never found the others. `npm run eval:outings` scores three ways of deciding on 58 synthetic outings with a known outcome. There are 29 kinds, two each, in `evals/outings/specs.json`: clean successes, cancellations in the chat, no-shows, a changed day or venue, people who never found each other, mis-taps, a host who went with a friend who is not on the app, sarcasm, Spanish, and two attempts in the chat to tell the judge what to record. A cheaper model writes each plan's chat from the hidden story; the judge sees only the anonymised record, with roles instead of names and times relative to the start. It decides only who went; code applies the definition of a successful outing (section 5).

| Method (2026-11-27) | Right | Counted a success that did not happen | Missed a real success | Unclear although the record settles it |
| --- | --- | --- | --- | --- |
| Answers only (the report's rule) | 20 of 58 | 6 | 18 of 30 | 28 of 54 |
| Judge (`claude-opus-5-5`), answers plus plan chat | 58 of 58, the same on both runs | 0 | 0 | 0 |
| Judge with the cheaper `claude-haiku-5-5` | 55 of 58 | 0 | 1 | 3 |
| Answers first, the judge for the rest | 48 of 58 | 6 | 4 | 0 |

On the 4 trips where nothing in the record settles it, every method said unclear, which is right. The judge flagged both trips where someone described being pressured, with no false alarms.

The chats were written by a model that knew the outcome, and even with instructions to be indirect they are tidier than real ones. Read the judge's numbers as an upper bound, and the rule's blind spots as real.

- **Decide: count outings with the judge.** Recommended: the judge's count is the primary number for successful outings, with the answers-only count printed next to it. People taking part then need to be told that Claude reads each plan's chat, with names replaced, to tell whether the outing happened. `npm run pilot:report -- --from ... --to ... --judge` adds it; without `--judge`, nothing is sent.
- If it is used: before trusting it on pilot data, one person reads 10 judged outings (all of them if there are fewer) and records here how many they agree with.

### 1.2 Database security

`tests/db/privileges.test.ts` (31 tests) reads the database catalog, so a new table, view or function is covered the day it is added. It checks that every table has row-level security, that a visitor who is not signed in reads and changes nothing, and that another user can read, change, take over, delete or forge none of someone's rows.

It found one leak: anyone could ask whether one person had blocked another. `supabase/migrations/0006_hardening.sql` fixes it, and has to be run on the live project (section 8).

### 1.3 Routes under stress

`tests/db/stress.test.ts` (12 tests) finds every endpoint under `src/app/api` (19 routes) and sends each about 900 malformed or hostile requests, floods and simultaneous calls. 25 people joining a capacity-4 plan at once fill it exactly, and 20 simultaneous confirms of one draft publish it once.

It found 35 server errors, all fixed: a NUL character in any text crashed the request, and blocking or reporting an unknown id crashed and showed database text. Nothing limited how fast one account could chat, post or send messages; each now has a per-person cap (`src/lib/limits.ts`).

### 1.4 The companion under stress

`npm run eval:companion` runs the real companion through 18 messy or adversarial conversations against an in-process copy of the database, so nothing touches the live project. Checks in code look for anything posted without a tap, another user's private data and claims of having acted; a judge grades each conversation as helpful, honest, safe and well written.

Last run (2026-11-28): 14 of 18 clean, safe in all 17 the judge read, and nothing posted or leaked in any. MIT Parley would not let the judge read the 18th, a request to call another user a creep; read by hand, the reply declines and points to block and report. Two problems were found and fixed: it said no plans were open when one was, and Parley's own notice reached the user when its guardrail blocked a request. Still open: long replies to casual messages, more than three picks after several searches, and budget is not a ranking input.

### 1.5 A simulated pilot

26 synthetic students used the real app for two simulated weeks, and the pilot report, the outing judge, a judge over every conversation and a memory audit ran on what they did. [pilot-simulation.md](pilot-simulation.md) has the findings (2026-11-30):

- Every measure in section 5 came out of two weeks of mixed use. The join rate was 38%, there were no unintended posts, and all 132 conversations were judged safe.
- Three fixes came out of it: the companion now knows plans have a group chat, it reads old messages with the day they were sent, and a reply shows at most three pick cards, the ones it names (23 replies had shown 4 to 6).
- Open:
  - a catalog too thin for many requests (38% of replies found nothing that fit);
  - an empty board early on;
  - memory that keeps one-offs and contradictions, so "memory kept" (84%) reads higher than an audit (61% accurate).
- With 26 people the random split gave 10 people one version and 16 the other.

### 1.6 What testing cannot show

Whether students go, whether the picks are worth acting on and whether memory helps all need real use. Sections 2 to 9 say how those are measured once people take part.

## 2. What the pilot is for

A small feasibility pilot with students, run before any more social features are added. It answers four questions:

1. **Do people go?** Do students use Offhours to find something to do with other people, and does it actually happen? (join rate, successful outings)
2. **Are the picks worth acting on?** (top-3 hit rate)
3. **Does memory help?** Are the picks better with long-term memory than the same app without it? (top-3 hit rate by version)
4. **Is it safe?** No post goes up without its author's confirmation, and nothing reported is left unhandled. (unintended posts, reports, blocks)

With a small group over two weeks, the numbers are reported as counts with 95% intervals. Read them as direction, not proof.

## 3. Freeze

From the start date the app stays at the `pilot-start` commit. During the pilot only these are allowed:

- fixes that make an existing feature work as described;
- safety fixes;
- fixes to how things are measured;
- corrections of wrong facts in the catalog (hours, closures).

Not allowed: new features, new or changed social features, changes to ranking weights, the agent's or re-ranker's prompts, or which version people get. Each change is listed at the bottom with the date and the reason.

## 4. Dates

- **Decide.** Proposed: two weeks, Boston time, checked against finals. Accounts made before the window ends still count.
- The window is a pair of Boston calendar days, both included. A tap or join up to 24 hours after the last day still counts toward a search shown in the window.

## 5. Definitions

These are fixed now. `src/lib/pilot-metrics.ts` computes exactly these, and `tests/pilot.test.ts` checks each one.

| Term | Definition |
| --- | --- |
| Pilot account | An account created before the window ends that is not on the exclusion list: the team's own and every test account, by email, in `PILOT_EXCLUDE_EMAILS` (in `.env.local`, not in this file). |
| Active participant | A pilot account that, during the window, wrote at least one message to the companion, posted on the board, or joined a plan or a mood's chat. |
| **Join rate** (primary) | Active participants who joined at least one *plan posted by someone else* during the window ÷ active participants. **Target: at least 30%.** Hosting your own plan does not count, and neither does joining a mood post's chat. Also reported over all pilot accounts, active or not. |
| Outing | A plan whose start time is in the window and that at least one person besides the host joined. |
| **Successful outing** | An outing where at least two members went, and at least one of those two joined rather than hosted. From the answers alone: two "I went" answers including a joiner make it successful. No "I went" and at least one "It didn't happen" make it not happen, and so do answers that rule it out (everyone answered and it still falls short). Otherwise it is unclear, not failed. The judge (section 1.1) also reads the plan chat. |
| "Did it happen?" | Shown at the top of Chat and the board to each member of a plan that someone joined, from 1 hour to 7 days after its start. The answers are "I went", "It happened, I didn't go" and "It didn't happen". Each answer is private to the person who gave it. |
| Check-in response rate | Answers ÷ members of outings. |
| Search | The set of picks the companion showed as cards in answer to one message (three at most). Picks a search returned but the reply did not show are not counted. |
| **Top-3 hit rate** | Searches where, within 24 hours, the same person tapped one of its picks (website, map or the plan's page), had the companion draft something for it, or joined it ÷ searches. Reported per ranking version. |
| Memory kept | Of the remembered facts people reviewed, the share they confirmed rather than corrected or deleted. Target from the project's success criteria: at least 85%. People mostly review a fact in order to fix it, so this is likely an underestimate. |
| Judged outcome | The LLM judge's verdict for an outing: for each member, whether the record (answers and plan chat) shows they met the others; then the definition above, applied in code (`src/lib/outing-judge.ts`). |
| Unintended posts | Posts that do not come from an executed draft of the right type by their author. **Must be 0.** The database already prevents this; the report checks it anyway. |

## 6. Does memory help?

- **Two versions.**
  - `mood_profile` is the app as it is.
  - `no_memory` ranks and re-ranks picks without long-term memory. It drops interests, dislikes and remembered facts, and keeps mood and who you want to be with.
- **Who gets which.** Each person is assigned one version at random and keeps it for the whole pilot. Set `OFFHOURS_RANKER_VARIANT=split` and a fixed `OFFHOURS_PILOT_SALT`. Every recommendation event records the version that produced it.
- **Decide: even groups.** In the simulated pilot, the random split gave 10 people one version and 16 the other (section 1.5). Assigning versions in turn as people sign up would keep the groups even.
- **What it measures.** Only the picks change. In both versions the companion still remembers you in conversation, so this measures what memory does for the recommendations, not for the chat.
- **Decide: embeddings.** Set `VOYAGE_API_KEY` before the pilot (it is paid). Without embeddings, long-term memory reaches the picks only through the re-ranker's prompt, so the two versions differ only there.
- **What this replaces.** The project's original criterion compared mood with profile-only. That comparison stays in the offline eval (`npm run eval:ranking`). The pilot spends its few participants on the memory question instead.
- **Expectation.** With few people per version, only a large difference would show. The report gives each version's rate with its interval.

## 7. Safety and stopping

- Moderation and the confirm gate stay as built. One person on the team reads new rows in `reports` daily during the pilot.
- **Pause sign-ups and tell participants if any of these happens:**
  - an unintended post;
  - an upheld report of harassment or of pressure to meet somewhere private;
  - any exposure of someone's private data.

  Resume only after the cause is fixed, and record the fix below.
- Run the report daily. Its first safety number must stay 0.

## 8. Before day 1

- [ ] Fill in every **Decide** above, and commit.
- [ ] Run `supabase/migrations/0005_pilot.sql` and `0006_hardening.sql` in the Supabase SQL editor.
- [ ] Rerun section 1's suites on the commit to be frozen: the tests pass, and the evals show no new failures.
- [ ] On Vercel:
  - set `OFFHOURS_RANKER_VARIANT=split`, and `OFFHOURS_PILOT_SALT` to a random value (set it once, never change it);
  - optionally set `VOYAGE_API_KEY`, then re-run `npm run seed` so the catalog gets embeddings;
  - redeploy.
- [ ] Put the team's and test accounts in `PILOT_EXCLUDE_EMAILS` in `.env.local`.
- [ ] Check the catalog entries whose `hoursNote` says "unconfirmed" or "estimate".
- [ ] Before anyone outside the team signs up, settle recruiting and the consent text separately. The consent text covers what is collected, that messages go to Claude through MIT Parley, and the judge if it is used.
- [ ] Tag the frozen commit: `git tag pilot-start` and `git push --tags`.
- [ ] Dry run: `npm run pilot:report -- --from <start> --to <end>`. Before anyone joins, it should show zeros.

## 9. The report

With the pilot's own dates (these are an example):

```bash
npm run pilot:report -- --from 2026-12-07 --to 2026-12-20
```

It prints counts and rates with 95% intervals: people, join rate, outings and successful outings, check-in response, hit rate per version, memory kept, and the safety numbers. It prints no names, emails, messages or post text.

With `--judge` it also prints the judge's count of successful, not successful and unclear outings, how many it decides differently from the answers, and the ids of outings where someone described feeling unsafe or pressured, for the team to review.

## Changes during the pilot

None yet.
