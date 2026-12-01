import { PICKS } from "@/lib/config";
import type { Card } from "@/lib/types";

export type PickCard = Extract<Card, { type: "pick" }>;

/**
 * Which pick cards a reply shows.
 *
 * Each search adds up to three picks, so a turn with several searches (an
 * outing with stops, or a second try after nothing matched) can have six or
 * more while the reply offers three. Then the cards follow the reply: the picks
 * it names, in the order it names them, then any open plan it did not name
 * (other people's plans are what the board is for, and a reply sometimes
 * misses one). When it names none of them, the latest search's picks.
 */
export function choosePicks(picks: PickCard[], reply: string, limit = PICKS): PickCard[] {
  if (picks.length <= limit) return picks;
  const text = ` ${normalize(reply)} `;
  const named = picks
    .map((card) => ({ card, at: firstMention(card, reply, text) }))
    .filter((m) => m.at >= 0)
    .sort((a, b) => a.at - b.at)
    .map((m) => m.card);
  const plans = picks.filter((c) => c.kind === "open_plan" && !named.includes(c));
  const chosen = [...named, ...plans].slice(0, limit);
  return chosen.length > 0 ? chosen : picks.slice(-limit);
}

/** Where the reply first names this pick, or -1. */
function firstMention(card: PickCard, reply: string, text: string): number {
  const at = namesOf(card)
    .map((name) => text.indexOf(` ${name} `))
    .concat(acronymsOf(card).map((a) => reply.search(new RegExp(`\\b${a}\\b`))))
    .filter((i) => i >= 0);
  return at.length > 0 ? Math.min(...at) : -1;
}

/** Words that say what kind of place it is, not which one: "Trident Booksellers & Cafe" is "Trident". */
const GENERIC = new Set(
  "the a an and cafe coffee bookseller booksellers bookstore books theatre theater cinema museum museums gallery market library club bar pub hall center centre".split(" "),
);

/**
 * The ways a reply might name a pick: its title and venue, and each without
 * what follows a comma or bracket ("Boston Public Library, Central Library").
 * A venue also without what follows " at " ("Sacco's Bowl Haven at Flatbread
 * Company"); not a title, where " at " joins what and where ("A film at the
 * Brattle Theatre" is not named by "a film"). And a venue without the words
 * that say what kind of place it is ("the Brattle", "Passim").
 */
function namesOf(card: PickCard): string[] {
  const names = new Set<string>();
  const add = (s: string) => {
    const name = normalize(s).replace(/^(the|a|an) /, "");
    if (name.length >= 4) names.add(name);
  };
  for (const raw of [card.title, card.venueName ?? ""]) {
    add(raw);
    add(raw.split(/,|\(| - | – /)[0]);
  }
  if (card.venueName) {
    const core = card.venueName.split(/,|\(| at /)[0];
    add(core);
    const words = normalize(core).split(" ");
    while (words.length > 0 && GENERIC.has(words[0])) words.shift();
    while (words.length > 0 && GENERIC.has(words[words.length - 1])) words.pop();
    add(words.join(" "));
  }
  return [...names];
}

/** "Institute of Contemporary Art" is often "the ICA". Matched by case, so "HAM" is not "ham". */
function acronymsOf(card: PickCard): string[] {
  return [card.title, card.venueName ?? ""]
    .map((raw) => raw.split(/,|\(/)[0].match(/\b[A-Z]/g)?.join("") ?? "")
    .filter((a) => a.length >= 3);
}

function normalize(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/&/g, " and ")
    .replace(/'(?![a-z])|(?<![a-z])'/g, " ")
    .replace(/[^a-z0-9']+/g, " ")
    .trim();
}
