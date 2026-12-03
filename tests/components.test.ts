import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CardList } from "@/components/cards";
import { LinkedText } from "@/components/linked-text";
import { SourceCredit } from "@/components/source-credit";
import type { Card } from "@/lib/types";

/** What a reply from the companion shows under its text, rendered to HTML. */

const pick = (over: Partial<Extract<Card, { type: "pick" }>> = {}): Card => ({
  type: "pick",
  candidateId: "a1",
  kind: "activity",
  title: "Brattle Theatre",
  reason: "A double feature tonight.",
  startsAt: null,
  area: "Harvard Square",
  url: "https://brattlefilm.org/",
  venueName: "Brattle Theatre",
  address: "40 Brattle St, Cambridge",
  lat: 42.3735,
  lng: -71.1204,
  openUntil: null,
  travelMinutes: 12,
  travelMode: "walk",
  hoursCheckedAt: null,
  hoursNote: "Screening times vary; check the listings.",
  source: "osm",
  ...over,
});

describe("what a reply shows", () => {
  it("credits OpenStreetMap on its places, and nothing for other sources", () => {
    expect(renderToStaticMarkup(createElement(SourceCredit, { source: "osm" }))).toContain(
      '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer"',
    );
    for (const source of ["seed", "campus", null, undefined]) {
      expect(renderToStaticMarkup(createElement(SourceCredit, { source }))).toBe("");
    }
  });

  it("lists the pages the companion read as links that open apart, and never a script address", () => {
    const cards: Card[] = [
      pick(),
      pick({ candidateId: "a2", title: "Harvard Art Museums", source: "seed" }),
      { type: "source", url: "https://brattlefilm.org/coming-soon/", title: "Upcoming Films & Events", site: "brattlefilm.org" },
      { type: "source", url: "javascript:alert(1)", title: "Bad", site: "evil.example" },
    ];
    const html = renderToStaticMarkup(createElement(CardList, { cards, actions: {} }));
    expect(html).toContain("Checked on the web:");
    expect(html).toContain('href="https://brattlefilm.org/coming-soon/" target="_blank" rel="noopener noreferrer nofollow"');
    expect(html).toContain("Upcoming Films &amp; Events");
    expect(html).not.toContain("javascript:");
    // One credit: the OpenStreetMap place has it, the sample place does not.
    expect(html.match(/openstreetmap\.org\/copyright/g)).toHaveLength(1);
  });

  it("makes web addresses in a reply into links, leaving punctuation outside", () => {
    const html = renderToStaticMarkup(createElement(LinkedText, { text: "See https://brattlefilm.org/calendar. Not javascript:alert(1) or www.example.com" }));
    expect(html).toMatch(/^See <a href="https:\/\/brattlefilm\.org\/calendar" target="_blank" rel="noopener noreferrer nofollow"[^>]*>https:\/\/brattlefilm\.org\/calendar<\/a>\. Not javascript:alert\(1\) or www\.example\.com$/);
  });
});
