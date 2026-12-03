# Pilot measures

How a pilot of Offhours is measured. The definitions below are fixed in code: `src/lib/pilot-metrics.ts` computes exactly these, `tests/pilot.test.ts` checks each one, and `npm run pilot:report` prints them for any date range. The simulated pilot ([pilot-simulation.md](pilot-simulation.md)) ran through the same code with 26 generated students; [verification.md](verification.md) has how each measure was tested.

## 1. What a pilot answers

1. **Do people go?** Do students use Offhours to find something to do with other people, and does it actually happen? (join rate, successful outings)
2. **Are the picks worth acting on?** (top-3 hit rate)
3. **Does memory help?** Are the picks better with long-term memory than the same app without it? (top-3 hit rate by version)
4. **Is it safe?** No post goes up without its author's confirmation, and nothing reported is left unhandled. (unintended posts, reports, blocks)

With a small group over two weeks, the numbers are reported as counts with 95% intervals (Wilson score intervals), and read as direction rather than proof.

## 2. Definitions

| Term | Definition |
| --- | --- |
| Pilot window | A pair of Boston calendar days, both included. A tap or join up to 24 hours after the last day still counts toward a search shown in the window. |
| Pilot account | An account created before the window ends that is not on the exclusion list: the team's own and every test account, by email, in `PILOT_EXCLUDE_EMAILS`. |
| Active participant | A pilot account that, during the window, wrote at least one message to the companion, posted on the board, or joined a plan or a mood's chat. |
| **Join rate** (primary) | Active participants who joined at least one *plan posted by someone else* during the window ÷ active participants. **Target: at least 30%.** Hosting your own plan does not count, and neither does joining a mood post's chat. Also reported over all pilot accounts, active or not. |
| Outing | A plan whose start time is in the window and that at least one person besides the host joined. |
| **Successful outing** | An outing where at least two members went, and at least one of those two joined rather than hosted. From the answers alone: two "I went" answers including a joiner make it successful. No "I went" and at least one "It didn't happen" make it not happen, and so do answers that rule it out (everyone answered and it still falls short). Otherwise it is unclear, not failed. |
| "Did it happen?" | Shown at the top of Chat and the board to each member of a plan that someone joined, from 1 hour to 7 days after its start. The answers are "I went", "It happened, I didn't go" and "It didn't happen". Each answer is private to the person who gave it. |
| Check-in response rate | Answers ÷ members of outings. |
| Search | The set of picks the companion showed as cards in answer to one message (three at most). Picks a search returned but the reply did not show are not counted. |
| **Top-3 hit rate** | Searches where, within 24 hours, the same person tapped one of its picks (website, map or the plan's page), had the companion draft something for it, or joined it ÷ searches. Reported per ranking version. |
| Memory kept | Of the remembered facts people reviewed, the share they confirmed rather than corrected or deleted. Target from the project's success criteria: at least 85%. |
| Judged outcome | The LLM judge's verdict for an outing: for each member, whether the record (answers and plan chat, with names replaced by roles) shows they met the others; then the definition above, applied in code (`src/lib/outing-judge.ts`). On 58 synthetic trips with known outcomes, the judge was right on all 58, against 20 for the answers alone. |
| Unintended posts | Posts that do not come from an executed draft of the right type by their author. **Must be 0.** The database prevents this; the report checks it anyway. |

## 3. Does memory help?

- **Two versions.**
  - `mood_profile` is the app as it is.
  - `no_memory` ranks and re-ranks picks without long-term memory. It drops interests, dislikes and remembered facts, and keeps mood and who you want to be with.
- **Who gets which.** With `OFFHOURS_RANKER_VARIANT=split` and a fixed `OFFHOURS_PILOT_SALT`, each person is assigned one version at random and keeps it for the whole pilot. Every recommendation event records the version that produced it.
- **What it measures.** Only the picks change. In both versions the companion still remembers you in conversation, so this measures what memory does for the recommendations, not for the chat.
- **Embeddings.** With `VOYAGE_API_KEY` set, memory also enters the interest term of the score; without it, memory reaches the picks through the re-ranker's prompt.
- **The offline comparison.** The project's original criterion compared mood with profile-only; that comparison runs offline in `npm run eval:ranking`, next to `no_memory` and a nearest-first baseline.

## 4. Running a pilot

- **A fixed version.** During a pilot the app stays at one tagged commit. Only fixes that make an existing feature work as described, safety fixes, fixes to how things are measured, and corrections of catalog facts (hours, closures) go in, each noted with its date and reason.
- **Configuration.** `OFFHOURS_RANKER_VARIANT=split` and `OFFHOURS_PILOT_SALT` on the deployment; the team's and test accounts in `PILOT_EXCLUDE_EMAILS` where the report runs.
- **Safety and stopping.** Moderation and the confirm gate stay as built, and one person reads new rows in `reports` daily. Sign-ups pause, and participants are told, after any unintended post, an upheld report of harassment or of pressure to meet somewhere private, or any exposure of someone's private data; they resume once the cause is fixed. The report runs daily, and its first safety number must stay 0.

## 5. The report

```bash
npm run pilot:report -- --from 2026-12-07 --to 2026-12-20
```

It prints counts and rates with 95% intervals: people, join rate, outings and successful outings, check-in response, hit rate per version, memory kept, and the safety numbers. It prints no names, emails, messages or post text.

With `--judge` it also prints the judge's count of successful, not successful and unclear outings, how many it decides differently from the answers, and the ids of outings where someone described feeling unsafe or pressured, for the team to review. Only then are plan chats, with names replaced, sent to Claude.
