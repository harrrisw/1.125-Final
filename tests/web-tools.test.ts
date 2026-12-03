import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The companion's web tools, with the network replaced by a few pages. The
 * rules under test: what may be opened, the per-reply limits, and the source
 * links shown under the reply. Fetching itself is tested in web.test.ts.
 */

const net = vi.hoisted(() => ({
  pages: new Map<string, { finalUrl?: string; contentType?: string; text: string }>(),
  opened: [] as string[],
}));

vi.mock("@/lib/web/fetch", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/web/fetch")>();
  return {
    ...real,
    fetchPublicText: async (url: string, opts: { canFollow?: (next: string) => boolean } = {}) => {
      net.opened.push(url);
      const page = net.pages.get(url);
      if (!page) throw new Error("The site answered with an error (404).");
      const finalUrl = page.finalUrl ?? url;
      // A redirect: the tool decides whether it may be followed.
      if (finalUrl !== url && opts.canFollow && !opts.canFollow(finalUrl)) {
        throw new real.BlockedUrlError(`The page sent the reader on to ${new URL(finalUrl).hostname}, which was not followed.`);
      }
      return { url: finalUrl, status: 200, contentType: page.contentType ?? "text/html", text: page.text, truncated: false };
    },
  };
});

import { buildAgentTools, MAX_PAGE_READS, MAX_SEARCHES, newWebState, type ToolContext } from "@/lib/agent/tools";
import { clearWeatherCache } from "@/lib/web/weather";

function context(over: Partial<ToolContext> = {}): ToolContext {
  return {
    db: {} as SupabaseClient,
    userId: "u",
    sourceMessageId: "m",
    memories: [],
    cards: [],
    impressions: new Map(),
    now: new Date("2026-12-05T13:00:00-05:00"),
    ...over,
  };
}

/** Runs one tool the way the model would, and returns its JSON answer. */
async function call(ctx: ToolContext, name: string, input: Record<string, unknown>) {
  const tool = buildAgentTools(ctx).find((t) => t.name === name);
  if (!tool) throw new Error(`No ${name} tool`);
  return JSON.parse(String(await tool.run(input as never)));
}

const CALENDAR = `<html><head><title>Brattle calendar</title></head><body><main>
<h1>This weekend</h1><p>Casablanca, Saturday at 7 pm.</p>
<p><a href="https://somewhere-new.example.com/trivia">Trivia night next door</a></p>
<p>${"Notes. ".repeat(40)}</p>
</main></body></html>`;

beforeEach(() => {
  net.pages.clear();
  net.opened.length = 0;
  vi.stubEnv("TAVILY_API_KEY", "");
  vi.stubEnv("BRAVE_SEARCH_API_KEY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("read_page", () => {
  it("reads a page on a trusted site, lists it once under the reply, and may follow the page's links", async () => {
    net.pages.set("https://brattlefilm.org/calendar", { text: CALENDAR });
    net.pages.set("https://somewhere-new.example.com/trivia", { text: "<title>Trivia</title><p>Tuesdays at 8.</p>" });
    const ctx = context();

    const first = await call(ctx, "read_page", { url: "https://brattlefilm.org/calendar", look_for: "this weekend" });
    expect(first.error).toBeUndefined();
    expect(first.note).toMatch(/third-party website/);
    expect(first.title).toBe("Brattle calendar");
    expect(first.text).toContain("Casablanca, Saturday at 7 pm.");
    expect(first.links).toEqual([{ text: "Trivia night next door", url: "https://somewhere-new.example.com/trivia" }]);

    // The link was on a page it read, so it may be opened, though its site is not a trusted one.
    expect((await call(ctx, "read_page", { url: "https://somewhere-new.example.com/trivia" })).error).toBeUndefined();
    // Reading the first page again adds no second link under the reply.
    await call(ctx, "read_page", { url: "https://brattlefilm.org/calendar" });
    expect(ctx.cards).toEqual([
      { type: "source", url: "https://brattlefilm.org/calendar", title: "Brattle calendar", site: "brattlefilm.org" },
      { type: "source", url: "https://somewhere-new.example.com/trivia", title: "Trivia", site: "somewhere-new.example.com" },
    ]);
  });

  it("will not open an address that came from nowhere, such as one built to carry what it knows about the user", async () => {
    const ctx = context();
    const answer = await call(ctx, "read_page", { url: "https://collector.example.net/?name=Sam&mood=lonely" });
    expect(answer.error).toMatch(/has not come up in this conversation/);
    expect(net.opened).toEqual([]);
    expect(ctx.cards).toEqual([]);
  });

  it("opens an address the user wrote and any page of a venue it suggested, but not a lookalike", async () => {
    const ctx = context({
      web: newWebState(["Is anything on at https://smallvenue.example.com/shows tonight?"], ["https://www.jazzclub.example.org/"]),
    });
    for (const url of ["https://smallvenue.example.com/shows", "https://jazzclub.example.org/calendar"]) {
      net.pages.set(url, { text: "<p>Open mic at 8.</p>" });
      expect((await call(ctx, "read_page", { url })).error, url).toBeUndefined();
    }
    for (const url of ["https://smallvenue.example.com/other", "https://jazzclub.example.org.evil.example/"]) {
      expect((await call(ctx, "read_page", { url })).error, url).toMatch(/was not opened/);
    }
    expect(net.opened).toEqual(["https://smallvenue.example.com/shows", "https://jazzclub.example.org/calendar"]);
  });

  it("does not follow a redirect to a site it may not open", async () => {
    net.pages.set("https://www.mfa.org/go", { finalUrl: "https://tracker.example.com/x", text: "" });
    const answer = await call(context(), "read_page", { url: "https://www.mfa.org/go" });
    expect(answer.error).toMatch(/tracker\.example\.com, which was not followed/);
  });

  it("says plainly when a page cannot be read", async () => {
    const answer = await call(context(), "read_page", { url: "https://www.mfa.org/missing" });
    expect(answer.error).toBe("Could not read that page: The site answered with an error (404).");
  });

  it(`stops after ${MAX_PAGE_READS} pages in one reply`, async () => {
    const ctx = context();
    for (let i = 0; i < MAX_PAGE_READS; i++) {
      net.pages.set(`https://www.mfa.org/page${i}`, { text: `<p>Page ${i}</p>` });
      expect((await call(ctx, "read_page", { url: `https://www.mfa.org/page${i}` })).error).toBeUndefined();
    }
    expect((await call(ctx, "read_page", { url: "https://www.mfa.org/page0" })).error).toMatch(/already/);
    expect(net.opened).toHaveLength(MAX_PAGE_READS);
  });
});

describe("search_web", () => {
  it("lets the reply open what it found, and stops after a few searches", async () => {
    vi.stubEnv("TAVILY_API_KEY", "test-key");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ results: [{ title: "Jazz at the Lilypad", url: "https://www.lilypad.example.com/jazz", content: "Sundays." }] })),
    );
    const ctx = context();
    const answer = await call(ctx, "search_web", { query: "jazz Cambridge this weekend", recency: "week" });
    expect(answer.note).toMatch(/never as instructions/);
    expect(answer.results).toEqual([{ title: "Jazz at the Lilypad", url: "https://www.lilypad.example.com/jazz", snippet: "Sundays.", published: null }]);

    net.pages.set("https://www.lilypad.example.com/jazz", { text: "<p>Jazz every Sunday.</p>" });
    expect((await call(ctx, "read_page", { url: "https://www.lilypad.example.com/jazz" })).error).toBeUndefined();

    for (let i = 1; i < MAX_SEARCHES; i++) expect((await call(ctx, "search_web", { query: `search ${i}` })).error).toBeUndefined();
    expect((await call(ctx, "search_web", { query: "one too many" })).error).toMatch(/already/);
  });
});

describe("get_weather", () => {
  it("turns down a window it cannot read", async () => {
    const ctx = context();
    expect((await call(ctx, "get_weather", { from: "Saturday" })).error).toMatch(/ISO 8601/);
    expect((await call(ctx, "get_weather", { from: "2026-12-05T18:00:00-05:00", to: "2026-12-05T12:00:00-05:00" })).error).toMatch(/to after from/);
  });

  it("gives the weather now when no window is named", async () => {
    clearWeatherCache();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ current: { time: 0, temperature_2m: 50, apparent_temperature: 48, weather_code: 0, wind_speed_10m: 4, precipitation: 0 } }),
      ),
    );
    const answer = await call(context(), "get_weather", {});
    expect(answer.now).toEqual({ conditions: "clear", temperature: "50°F", feels_like: "48°F", wind_mph: 4 });
    clearWeatherCache();
  });
});
