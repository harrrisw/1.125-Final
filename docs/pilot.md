# Offhours pilot plan

**Status: draft, written 2026-11-26, before any participant.** The items marked **Decide** are open. Fill them in, commit this file, and tag that commit `pilot-start` before the first participant signs up. After that, the definitions below do not change. Anything that does change goes under [Changes during the pilot](#changes-during-the-pilot), with the date and the reason.

## 1. What the pilot is for

A small feasibility pilot with students, run before any more social features are added. It answers four questions:

1. **Do people go?** Do students use Offhours to find something to do with other people, and does it actually happen? (join rate, successful outings)
2. **Are the picks worth acting on?** (top-3 hit rate)
3. **Does memory help?** Are the picks better with long-term memory than the same app without it? (top-3 hit rate by version)
4. **Is it safe?** No post goes up without its author's confirmation, and nothing reported is left unhandled. (unintended posts, reports, blocks)

With about 20 people over two weeks, the numbers are reported as counts with 95% intervals. Read them as direction, not proof.

## 2. Freeze

From the start date the app stays at the `pilot-start` commit. During the pilot only these are allowed:

- fixes that make an existing feature work as described;
- safety fixes;
- fixes to how things are measured;
- corrections of wrong facts in the catalog (hours, closures).

Not allowed: new features, new or changed social features, changes to ranking weights, the agent's or re-ranker's prompts, or which version people get. Each change is listed at the bottom with the date and the reason.

## 3. Participants

- **Who.** Students with an address at one of the schools sign-up already allows (MIT, Harvard, BU, Northeastern, Tufts, BC, Brandeis, Emerson, Berklee, Wellesley, UMass Boston, Suffolk). Aged 18 or over, and around Boston during the pilot.
- **Not counted.** The team's own accounts and every test account. Their emails go in `PILOT_EXCLUDE_EMAILS` (in `.env.local`, not in this file), and the report leaves them out.
- **Decide: how many.** Proposed: 15 to 25.
- **Decide: how they are recruited.** Proposed: one announcement to the 1.125 class, plus two or three dorm or club lists the team belongs to. The same text goes to every channel, and the channel is recorded here. Any incentive is the same for everyone, and it does not depend on posting or joining.
- **Consent.** The announcement says:
  - what is collected: messages to the companion, what it remembers, posts and joins, taps on suggestions, and "Did it happen?" answers;
  - that messages are processed by Claude through MIT Parley;
  - that remembered facts can be deleted on the Memory page, and the whole account from Profile;
  - who to contact.

  Ask people not to share sensitive personal details. MIT Parley is approved for low- and medium-risk data only.
- **Decide: review.** Ask the instructors whether the pilot needs MIT COUHES review (or an exemption) before recruiting anyone outside the class.

## 4. Dates

- **Decide.** Proposed: two weeks, Boston time, checked against finals. Recruit and onboard in the week before. Accounts made during onboarding still count, as long as they are made before the window ends.
- The window is a pair of Boston calendar days, both included. A tap or join up to 24 hours after the last day still counts toward a search shown in the window.

## 5. Definitions

These are fixed now. `src/lib/pilot-metrics.ts` computes exactly these, and `tests/pilot.test.ts` checks each one.

| Term | Definition |
| --- | --- |
| Pilot account | An account created before the window ends that is not on the exclusion list. |
| Active participant | A pilot account that, during the window, wrote at least one message to the companion, posted on the board, or joined a plan or a mood's chat. |
| **Join rate** (primary) | Active participants who joined at least one *plan posted by someone else* during the window ÷ active participants. **Target: at least 30%.** Hosting your own plan does not count, and neither does joining a mood post's chat. Also reported over all pilot accounts, active or not. |
| Outing | A plan whose start time is in the window and that at least one person besides the host joined. |
| **Successful outing** | An outing where at least two members answer "I went", and at least one of those two joined rather than hosted. An outing with no "I went" and at least one "It didn't happen" counts as not happening. An outing with no answers counts as unknown, not as failed. |
| "Did it happen?" | Shown at the top of Chat and the board to each member of a plan that someone joined, from 1 hour to 7 days after its start. The answers are "I went", "It happened, I didn't go" and "It didn't happen". Each answer is private to the person who gave it. |
| Check-in response rate | Answers ÷ members of outings. |
| Search | The set of picks the companion showed in answer to one message. |
| **Top-3 hit rate** | Searches where, within 24 hours, the same person tapped one of its picks (website, map or the plan's page), had the companion draft something for it, or joined it ÷ searches. Reported per ranking version. |
| Memory kept | Of the remembered facts people reviewed, the share they confirmed rather than corrected or deleted. Target from the project's success criteria: at least 85%. People mostly review a fact in order to fix it, so this is likely an underestimate. |
| Unintended posts | Posts that do not come from an executed draft of the right type by their author. **Must be 0.** The database already prevents this; the report checks it anyway. |

## 6. Does memory help?

- **Two versions.**
  - `mood_profile` is the app as it is.
  - `no_memory` ranks and re-ranks picks without long-term memory. It drops interests, dislikes and remembered facts, and keeps mood and who you want to be with.
- **Who gets which.** Each person is assigned one version at random and keeps it for the whole pilot. Set `OFFHOURS_RANKER_VARIANT=split` and a fixed `OFFHOURS_PILOT_SALT`. Every recommendation event records the version that produced it.
- **What it measures.** Only the picks change. In both versions the companion still remembers you in conversation, so this measures what memory does for the recommendations, not for the chat.
- **Decide: embeddings.** Set `VOYAGE_API_KEY` before the pilot (it is paid). Without embeddings, long-term memory reaches the picks only through the re-ranker's prompt, so the two versions differ only there.
- **What this replaces.** The project's original criterion compared mood with profile-only. That comparison stays in the offline eval (`npm run eval:ranking`). The pilot spends its few participants on the memory question instead.
- **Expectation.** With about 10 people per version, only a large difference would show. The report gives each version's rate with its interval.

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
- [ ] Ask the instructors about COUHES.
- [ ] Run `supabase/migrations/0005_pilot.sql` in the Supabase SQL editor.
- [ ] On Vercel:
  - set `OFFHOURS_RANKER_VARIANT=split`, and `OFFHOURS_PILOT_SALT` to a random value (set it once, never change it);
  - optionally set `VOYAGE_API_KEY`, then re-run `npm run seed` so the catalog gets embeddings;
  - redeploy.
- [ ] Put the team's and test accounts in `PILOT_EXCLUDE_EMAILS` in `.env.local`.
- [ ] Check the catalog entries whose `hoursNote` says "unconfirmed" or "estimate".
- [ ] Tag the frozen commit: `git tag pilot-start` and `git push --tags`.
- [ ] Dry run: `npm run pilot:report -- --from <start> --to <end>`. Before anyone joins, it should show zeros.

## 9. The report

With the pilot's own dates (these are an example):

```bash
npm run pilot:report -- --from 2026-12-07 --to 2026-12-20
```

It prints counts and rates with 95% intervals: people, join rate, outings and successful outings, check-in response, hit rate per version, memory kept, and the safety numbers. It prints no names, emails, messages or post text.

## Changes during the pilot

None yet.
