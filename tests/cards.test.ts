import { describe, expect, it } from "vitest";
import { choosePicks, type PickCard } from "@/lib/agent/cards";

const pick = (title: string, venueName: string | null, kind: PickCard["kind"] = "activity"): PickCard => ({
  type: "pick",
  candidateId: title,
  kind,
  title,
  reason: "",
  startsAt: null,
  area: null,
  url: null,
  venueName,
});

const trident = pick("Trident Booksellers & Cafe", "Trident Booksellers & Cafe");
const brattle = pick("A film at the Brattle Theatre", "Brattle Theatre");
const passim = pick("Folk night at Club Passim", "Club Passim");
const bowling = pick("Candlepin bowling in Davis Square", "Sacco's Bowl Haven at Flatbread Company");
const bow = pick("Bow Market", "Bow Market");
const ica = pick("Institute of Contemporary Art", "Institute of Contemporary Art, Boston");
const ham = pick("Harvard Art Museums", "Harvard Art Museums");
const dinner = pick("Cheap group dinner in Chinatown", null, "open_plan");

const titles = (cards: PickCard[]) => cards.map((c) => c.title);

describe("which pick cards a reply shows", () => {
  it("shows every pick when there are three or fewer", () => {
    const picks = [trident, brattle, passim];
    expect(choosePicks(picks, "Nothing fit, sorry.")).toEqual(picks);
  });

  it("shows the picks the reply names, in the order it names them, three at most", () => {
    const reply =
      "Passim is the closest to live music. For something quieter, the Brattle has a matinee. " +
      "Or try Trident, and later Sacco’s Bowl Haven for candlepin.";
    expect(titles(choosePicks([trident, brattle, passim, bowling, bow], reply))).toEqual([
      "Folk night at Club Passim",
      "A film at the Brattle Theatre",
      "Trident Booksellers & Cafe",
    ]);
  });

  it("reads an acronym as a name, but only in capitals", () => {
    expect(titles(choosePicks([trident, ica, bow, ham], "The ICA in the Seaport is open until 9."))).toEqual([
      "Institute of Contemporary Art",
    ]);
    expect(titles(choosePicks([trident, ica, bow, ham], "Grab a ham sandwich at Bow Market."))).toEqual(["Bow Market"]);
  });

  it("does not take a common word or the start of a title for a name", () => {
    const reply = "Take a bow: a film tonight is a good idea, and Trident is close.";
    expect(titles(choosePicks([brattle, bow, trident, passim], reply))).toEqual(["Trident Booksellers & Cafe"]);
  });

  it("keeps an open plan the reply did not name, after the named picks", () => {
    const reply = "Bow Market is the easiest. Trident is a quiet second.";
    expect(titles(choosePicks([passim, dinner, bow, trident], reply))).toEqual([
      "Bow Market",
      "Trident Booksellers & Cafe",
      "Cheap group dinner in Chinatown",
    ]);
  });

  it("falls back to the latest search's picks when the reply names none", () => {
    const first = [trident, brattle, passim];
    const latest = [bowling, bow, ham];
    expect(choosePicks([...first, ...latest], "Here are a few ideas for tonight.")).toEqual(latest);
  });
});
