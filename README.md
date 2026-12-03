# Offhours

An AI companion for free time that learns your moods and interests, and lets you join what other students are up to. Term project for 1.125 Agentic Engineering.

**Live:** https://offhours-mu.vercel.app (sign-up is limited to the school email domains in `allowed_email_domains`).

## What it does

You tell the companion how you feel and how long you have. It finds something you can actually get to in that time, a place, an event or another student's open plan, remembers what you like, and drafts posts and joins for you to confirm.

- **Companion chat.** It reads your mood, energy, who you want around and how much time you have, and offers up to three picks, each with a reason, when it closes, how long the trip is, and when its hours were last checked. Every pick links to Google Maps and, where it has one, the venue's website, and "Show on a map" puts them on an in-app map.
- **Only places you can reach.** Picks are open long enough once you arrive, in daylight for parks that close at dusk, reachable on foot or by transit and back, and short enough a trip for the time you have.
- **Live places and events.** Besides 17 hand-checked places, the catalog refreshes daily from OpenStreetMap (museums, galleries, cinemas, theatres, libraries, bookshops, record shops, cafés, parks, viewpoints, climbing gyms and more) and from the next two weeks of public events on the MIT, Northeastern and Boston College calendars. Google Places and Ticketmaster join when their keys are set.
- **It looks things up.** The companion can read a venue's or a listing's own page (what is on, opening hours, prices), check the weather before suggesting something outdoors and, with a search key, search the web. The pages it read are linked under its reply. It opens only addresses that came up in the conversation or pages on trusted sites, and treats what it reads as information, never as instructions.
- **Plans with several stops.** For an outing like "art, then a walk, then a film", it searches once per stop and can save the outing privately to the Plans tab, with the stops in order, a map with the route, and one link that opens the whole route in Google Maps.
- **Memory you control.** Lasting facts appear in chat as "Noted", with Undo. The Memory page lists everything kept, to confirm, correct or delete. Your mood fades after six hours.
- **Explore and the board.** Browse places, events and other people's posts by mood, keyword or date. Post a mood or a plan, and joining a plan opens its group chat.
- **Profiles and direct messages.** A short profile with hobbies and a current mood, one-to-one messages, and block and report.
- **"Did it happen?"** After a plan that someone joined, each member answers privately whether it happened. That is how outings are counted.
- **The agent drafts, a person publishes.** Nothing goes on the board without your own tap on Confirm, and everything other people will see is moderated first.

## Install and run

Use Node.js 22 LTS (22.9 or newer), a [Supabase](https://supabase.com) project and a Claude API key.

1. **Install.**

   ```bash
   npm install
   ```

2. **Create the database.** In the Supabase SQL editor, run the files in `supabase/migrations` in order, `0001_init.sql` to `0007_live_sources.sql`. Each should end with "Success. No rows returned"; if the editor warns about a destructive operation (the files drop and recreate their own policies), confirm with "Run this query". Accounts are limited to the school domains in `allowed_email_domains` (at the top of `0001_init.sql`); add your own domain there to test.
3. **Set up sign-in.** Under Authentication > URL Configuration, set the Site URL to `http://localhost:3000` and add `http://localhost:3000/auth/confirm` as a redirect URL. Supabase's built-in mailer only reaches members of your Supabase organization, so for other people set up custom SMTP (Authentication > Emails > SMTP Settings), or switch "Confirm email" off for a quick local test. `npm run set-password` gives an existing account a password.
4. **Configure.**

   ```bash
   cp .env.example .env.local
   ```

   Fill in the Supabase URL and keys (Settings > API Keys) and `ANTHROPIC_API_KEY`: a key from platform.claude.com, or a key from [MIT Parley](https://parley.mit.edu) with `OFFHOURS_LLM_BASE_URL=https://parley.api.mit.edu`. The optional keys and settings are described in `.env.example`. Then check the connection; it lists the models the key can reach and makes each kind of call the app uses:

   ```bash
   npm run check:llm
   ```

5. **Fill the catalog and start the app** at http://localhost:3000. `npm run seed` loads only the 17 sample places; `npm run ingest` loads them with the live sources (OpenStreetMap and the campus calendars need no key) in about a minute.

   ```bash
   npm run ingest
   npm run dev
   ```

To check OpenStreetMap independently, run `npm run ingest -- --dry-run --only=osm`.
This needs no API key or `.env.local` and writes nothing to the database. A successful
run prints `osm: <count>`. The importer tries `OVERPASS_URL` first when set, then the
current VK Maps and Private.coffee endpoints, with a 55-second limit per server and
a three-minute limit overall. A failed server or an Overpass error inside an HTTP 200
response triggers the next server. If all fail, the command exits with code 1 and lists
the failures. Check that `OFFHOURS_OSM` is not `off` if the source is skipped.

After a successful check, run `npm run ingest -- --only=osm` with the Supabase settings
in `.env.local` to populate the catalog. The daily refresh also reports HTTP 503 and
`ok: false` if any enabled source fails, while keeping the full per-source report.

**Deploy to Vercel.** Import the repository at [vercel.com](https://vercel.com), keep the detected Next.js settings, and add the same environment variables as `.env.local` (`CRON_SECRET`, any long random string, switches on the two daily jobs in `vercel.json`: expiring stale drafts and refreshing the catalog). In Supabase, set the Site URL to the Vercel address and add `https://<that address>/auth/confirm` to the redirect URLs.

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the app at http://localhost:3000 |
| `npm test` | 334 unit, database and route tests (no network, no keys) |
| `npm run typecheck`, `npm run lint`, `npm run build` | Type check, ESLint, production build |
| `npm run seed` | Load `data/seed-activities.json` into the database |
| `npm run ingest` | Refresh the catalog from every source that is on; `-- --dry-run` counts without writing, `-- --only=osm,campus` picks sources |
| `npm run check:llm` | Check the Claude key, endpoint and models |
| `npm run set-password` | Give an existing account a password |
| `npm run eval:ranking` | Offline ranking comparison, top-3: the app's ranking against no memory, profile only and nearest first |
| `npm run eval:extraction` | Memory extraction against labelled chats (calls Claude) |
| `npm run eval:outings` | Scores the outing judge on 58 synthetic trips with known outcomes (calls Claude); `eval:outings:generate` writes the trips |
| `npm run eval:companion` | The real companion on 19 hard and adversarial scenarios, with checks in code and an LLM judge (calls Claude) |
| `npm run sim:pilot` | The simulated pilot: 26 generated students use the real app for two simulated weeks (calls Claude; about 45 minutes); `sim:personas` writes the students |
| `npm run pilot:report -- --from YYYY-MM-DD --to YYYY-MM-DD` | The pilot's numbers as `docs/pilot.md` defines them; `--judge` adds the LLM judge's count of outings |

## Architecture and implementation choices

```
 Browser (Next.js pages)  <->  Route handlers (src/app/api)  <->  Supabase: Postgres, row-level security, pgvector, auth
                                      |
                                      +--> Claude: Opus 5.5 (the agent), Haiku 5.5 (extraction, re-rank, moderation)
                                      +--> The web, for the agent: venue and listing pages, Open-Meteo weather, web search
 Vercel hosts the app and runs two daily jobs: expire stale drafts, and refresh the catalog from OpenStreetMap
 (Overpass API), the MIT, Northeastern and BC event calendars, and Google Places and Ticketmaster when keyed.
```

**One chat turn.**

1. **Understand** (`src/lib/understand`): a structured-output call reads the message into mood, energy, who you want around, free time and lasting facts, checked against a Zod schema.
2. **Remember** (`src/lib/memory`): the mood goes to `current_state` and fades in 6 hours; lasting facts go to `memory_items` and appear in chat as "Noted", with Undo.
3. **Recall**: the most relevant memories, the live mood and saved plans go into the agent's context.
4. **Match** (`src/lib/matcher`): hard filters; then only what can really be visited (`visit.ts`): open long enough once you arrive, daylight for dusk parks, reachable on foot or by transit while the T runs and back again, and a trip that fits your free time. Then `interest × mood × social` scoring, an optional kind of thing and area to stay near (`focus.ts`), and a re-rank by Claude that writes each pick's reason. The database returns the rows that fit the search first (`candidate_activities`, migration 0007), so its row limit never hides them.
5. **Offer** (`src/lib/agent`): the agent streams a reply with up to three picks; their cards follow the places the reply names (`cards.ts`). When the catalog is not enough it reads a venue's page, searches the web or checks the weather (`src/lib/web`), and the pages it read are linked under the reply.
6. **Act** (`src/lib/gate`): a draft waits for your tap; moderation checks any public text, and only then is it carried out.

**Choices.**

- **The rule lives in the database, not the prompt.** The agent's tools can only write a draft to `pending_actions`. Publishing goes through `execute_public_action`, which only the server role can call, after the author's own tap and moderation, and a trigger refuses any post or membership whose `created_from_action` does not point at a confirmed draft by its author. `tests/gate.test.ts` fails if code under `src/lib/agent` can import the executor or the admin database client.
- **The server acts as the signed-in user.** Each route handler builds a Supabase client from the person's session, so row-level security applies to the server as well as the browser. The service-role client is used only where a person cannot write directly: carrying out a confirmed draft, moderated profile saves, and the daily jobs.
- **Two models, two jobs.** `claude-opus-5-5` runs the agent loop through the Anthropic SDK's tool runner with nine tools (`src/lib/agent/tools.ts`): find activities, read the board, read a web page, search the web (only when a search key is set), check the weather, save a plan, and three that only draft (a post, a join, a calendar entry). `claude-haiku-5-5` makes the small structured calls (extraction, re-ranking, moderation), each with a Zod schema for its output.
- **Memory in two layers.** A short-lived state for how you are now, and long-term facts you can review; reviews are logged to `memory_feedback`.
- **One matcher for places, events and open plans**, so ranking with and without memory is a single switch (`OFFHOURS_RANKER_VARIANT`), and the pilot assigns each person one version at random.
- **Works through a gateway.** The app sends the full history each turn and repairs the event stream (`src/lib/llm/sse.ts`), so it runs through a gateway such as MIT Parley that keeps no conversation state.
- **Safety in layers.** Everything other people will see passes quick local rules and then a model check; blocks hide people in both directions; per-person rate limits are counted from each person's recent rows (`src/lib/limits.ts`); every route reads JSON through `readJson` (`src/lib/http.ts`).
- **Live sources that need no key.** OpenStreetMap through the Overpass API, and the Localist calendars that MIT, Northeastern and Boston College publish. Each is filtered for what suits a free hour: named places, cafés only with hours and a website and never a chain, events only when open to the public, no seminars, online-only events or away games. A place an earlier source already has (same name, within 200 metres) is not added twice. A place a source stops listing is retired after a complete run, never after one that came back short, and OpenStreetMap hours count as checked only on a mapper's recent check date.
- **What the agent reads on the web stays information.** It opens only addresses that came up in the conversation (the person's words, a search result, a link on a page it read) or pages on trusted sites (the venues it suggested, campus calendars, city and listing sites), so a page cannot steer it into sending someone's details to an address of its choosing (`src/lib/web/allowed.ts`). Every address, redirect and resolved IP is checked, so nothing on a private network can be reached (`src/lib/web/fetch.ts`), and one reply reads at most four pages and runs at most three searches.
- **Simple where it can be.** Chats refresh by polling; travel times are estimates from distance, with walking and transit speeds; the catalog is refreshed once a day rather than searched live, and the web tools fill the gaps when asked.

**Database.** 20 tables over seven migrations, all with row-level security. `tests/db/privileges.test.ts` reads the database catalog, so a new table, view or function is checked as soon as it exists.

```mermaid
erDiagram
  users ||--|| profiles : "has"
  users ||--o{ messages : "chats"
  users ||--o{ memory_items : "remembered"
  users ||--o| current_state : "live mood"
  users ||--o{ pending_actions : "drafts"
  messages ||--o{ pending_actions : "proposed in"
  pending_actions ||--o| posts : "created_from_action"
  pending_actions ||--o| memberships : "created_from_action"
  users ||--o{ posts : "authors"
  posts ||--o{ memberships : "has"
  users ||--o{ memberships : "joins"
  posts ||--o{ thread_messages : "group chat"
  activities ||--o{ posts : "at"
  users ||--o{ itineraries : "saves"
  itineraries ||--o{ itinerary_stops : "stops"
  activities ||--o{ itinerary_stops : "visits"
  users ||--o{ dm_threads : "in"
  dm_threads ||--o{ dm_messages : "holds"
  users ||--o{ blocks : "blocks"
  users ||--o{ reports : "reports"
  users ||--o{ rec_events : "shown and tapped"
  activities ||--o{ rec_events : "about"
  posts ||--o{ outing_checkins : "did it happen"
  users ||--o{ outing_checkins : "answers"
  users ||--o{ memory_feedback : "reviews"
  users ||--o| calendar_links : "links"
```

| Zone | Who can see it | Tables (main columns) |
| --- | --- | --- |
| Your companion | The owner only | `messages` (role, content, cards) · `memory_items` (kind, content, embedding, confidence) · `current_state` (mood, energy, social, time budget, expires) · `pending_actions` (type, payload, status, proposed_by) · `itineraries`, `itinerary_stops` (ordered stops with time and address) · `calendar_links` |
| Catalog | Everyone signed in, read-only | `activities` (title, category, tags, venue, address, location, start, opening hours, when they were checked, energy, noise, group fit, price, embedding) · `allowed_email_domains` |
| Social | Signed-in members; direct messages only to their two people | `profiles` (name, area, bio, hobbies, mood) · `posts` (mood or plan, body, place, start, capacity, `created_from_action`) · `memberships` (role, `created_from_action`) · `thread_messages` · `dm_threads`, `dm_messages` |
| Safety and measurement | The owner; the server reads them | `blocks` · `reports` · `rec_events` (impression, click, propose, join; ranker version, rank, score) · `memory_feedback` (confirmed, corrected, rejected) · `outing_checkins` |

`users` is Supabase's `auth.users`; deleting an account removes its rows.

**Testing.** Six layers, fastest first. Unit, database and route tests (334, with no keys) run with `npm test`, against every migration in an in-process Postgres (PGlite) as separate signed-in accounts. Above them: model evals judged by Claude (the companion on 19 hard scenarios, the outing judge on 58 synthetic trips), a simulated pilot with 26 generated students in place of real participants, and runs on the live site. [docs/verification.md](docs/verification.md) has every result and what it changed; [docs/pilot-simulation.md](docs/pilot-simulation.md) and [docs/case-studies.md](docs/case-studies.md) cover the simulated pilot; [docs/pilot.md](docs/pilot.md) defines each pilot measure.

| Path | What lives there |
| --- | --- |
| `src/app/(app)/` | Pages: Chat, Explore, Board, Messages, Plans, Profile, Memory, people's profiles and each post's group chat |
| `src/app/api/` | Route handlers: chat stream, confirm and cancel, posts and joins, group chat, profile, direct messages, block and report, memory, check-ins, daily jobs |
| `src/lib/agent/` | System prompt, the tools, the turn runner, and which pick cards a reply shows |
| `src/lib/understand/`, `src/lib/memory/` | Extraction schema and call; long-term facts and current state |
| `src/lib/matcher/` | Candidates, filters, the visit check, focus, scoring and re-rank |
| `src/lib/gate/` | `propose.ts` (agent side) and `execute.ts` (confirm side), kept apart |
| `src/lib/safety/`, `src/lib/limits.ts`, `src/lib/http.ts` | Moderation, per-person rate limits, safe JSON reading |
| `src/lib/integrations/`, `src/lib/areas.ts` | The catalog's sources (sample file, OpenStreetMap, campus calendars, Google Places, Ticketmaster), the daily refresh, neighbourhoods, the calendar link |
| `src/lib/web/` | Reading public web pages safely, which pages the agent may open, web search, weather |
| `src/lib/pilot-metrics.ts`, `src/lib/pilot-data.ts`, `src/lib/outing-judge.ts` | The pilot's measures, the rows they read, and the outing judge |
| `supabase/migrations/` | Schema, row-level security, the confirm-gate functions and triggers, saved plans, social features, opening hours, check-ins, hardening, live sources |
| `tests/`, `evals/` | Unit and database tests; the evals and the simulated pilot, with their kept results |
| `scripts/` | Seed, catalog refresh, Claude connection check, set a password, pilot report |
| `docs/` | Verification record, pilot measures, simulated pilot findings, case studies |
| `data/seed-activities.json` | The sample Boston-area catalog |

## Libraries, data, models and other resources

All the code in this repository was written for this project, with Claude Code as a pair programmer (commits it helped write carry a `Co-Authored-By` line). It uses these outside libraries, services, models and data.

| Kind | What | Used for |
| --- | --- | --- |
| Framework | [Next.js](https://nextjs.org) 16, [React](https://react.dev) 19, [Tailwind CSS](https://tailwindcss.com) 4 | Pages, route handlers, styling |
| Libraries | [`@supabase/supabase-js`](https://github.com/supabase/supabase-js) and [`@supabase/ssr`](https://github.com/supabase/ssr), [`@anthropic-ai/sdk`](https://github.com/anthropics/anthropic-sdk-typescript), [Zod](https://zod.dev) 4, [Leaflet](https://leafletjs.com) 1.9 | Database and sign-in, Claude calls and the agent's tool runner, schemas for model output and requests, the in-app map |
| Development | TypeScript 5, ESLint 9, [Vitest](https://vitest.dev) 5, [PGlite](https://pglite.dev) with pgvector, tsx | Types, lint, tests, an in-process Postgres for the database tests, running scripts |
| Services | [Supabase](https://supabase.com) (Postgres, row-level security, pgvector, auth), [Vercel](https://vercel.com) (hosting, daily jobs), [MIT Parley](https://parley.mit.edu) (the Claude gateway), Gmail SMTP (sign-up and password emails), [Open-Meteo](https://open-meteo.com) (weather), the [Overpass API](https://wiki.openstreetmap.org/wiki/Overpass_API) (OpenStreetMap data). Optional: [Tavily](https://tavily.com) or [Brave Search](https://brave.com/search/api/) (web search) | Running the app |
| Models | `claude-opus-5-5`: the agent, the judges, the simulated pilot's personas. `claude-haiku-5-5`: extraction, re-ranking, moderation, the synthetic outing chats and the simulated students. Optional: Voyage AI `voyage-3.5` embeddings | All model calls go through `ANTHROPIC_API_KEY`; embeddings only with `VOYAGE_API_KEY` |
| Data | `data/seed-activities.json`: 17 Boston-area places written for this project, with opening hours checked against each venue's own site (2026-11-26). Places from [OpenStreetMap](https://www.openstreetmap.org/copyright), © OpenStreetMap contributors, under the Open Database License (credited on each place). Public events from the MIT, Northeastern University and Boston College event calendars (their Localist feeds). Weather data by [Open-Meteo.com](https://open-meteo.com) (CC BY 4.0). Approximate neighbourhood centres in `src/lib/areas.ts`, written for this project. Optional adapters for the Google Places API and the Ticketmaster Discovery API, used when their keys are set. OpenStreetMap map tiles. Google Maps and Google Calendar links (plain URLs, no API) | The catalog, the companion's lookups, the map and the links |
| Methods | The standard sunrise equation for daylight (`src/lib/matcher/visit.ts`); Wilson score intervals for the pilot's small-number rates (`src/lib/pilot-metrics.ts`) | Parks that close at dusk; error bars on small counts |
