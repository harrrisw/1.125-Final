/**
 * Turns a fetched web page into what the companion needs: its title and
 * summary, the readable text of its main content, any events or opening
 * hours it publishes as schema.org data (many venue and listing pages do),
 * and its links, so a listing page can lead to the event page.
 *
 * Written for ordinary pages without a browser: scripts do not run, so a
 * page that builds itself in JavaScript comes back thin.
 */

export interface PageEvent {
  name: string;
  start: string | null;
  end: string | null;
  venue: string | null;
  address: string | null;
  price: string | null;
  url: string | null;
  status: string | null;
}

export interface PagePlace {
  name: string;
  hours: string[];
  address: string | null;
}

export interface PageLink {
  text: string;
  url: string;
}

export interface PageSummary {
  title: string | null;
  description: string | null;
  text: string;
  events: PageEvent[];
  places: PagePlace[];
  links: PageLink[];
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", copy: "©", reg: "®", trade: "™", middot: "·",
  bull: "•", eacute: "é", egrave: "è", aacute: "á", agrave: "à", oacute: "ó", uacute: "ú", iacute: "í",
  ntilde: "ñ", ccedil: "ç", uuml: "ü", ouml: "ö", auml: "ä", times: "×", deg: "°", frac12: "½", euro: "€",
  pound: "£", cent: "¢", dollar: "$", laquo: "«", raquo: "»", shy: "",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? whole;
  });
}

const squash = (text: string) => decodeEntities(text.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

function metaContent(html: string, names: string[]): string | null {
  for (const name of names) {
    const tag = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*>`, "i").exec(html)?.[0];
    const content = tag ? /content=["']([^"']*)["']/i.exec(tag)?.[1] : undefined;
    if (content?.trim()) return squash(content);
  }
  return null;
}

// --- schema.org data ---------------------------------------------------------------

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

function* walk(node: Json): Generator<Record<string, Json>> {
  if (Array.isArray(node)) {
    for (const item of node) yield* walk(item);
  } else if (node && typeof node === "object") {
    yield node;
    for (const value of Object.values(node)) if (value && typeof value === "object") yield* walk(value);
  }
}

const typesOf = (node: Record<string, Json>): string[] =>
  ([] as Json[]).concat(node["@type"] ?? []).filter((t): t is string => typeof t === "string");

const str = (value: Json | undefined): string | null => {
  if (typeof value === "string") return squash(value) || null;
  if (typeof value === "number") return String(value);
  if (value && typeof value === "object" && !Array.isArray(value)) return str(value.name ?? value["@id"] ?? null);
  if (Array.isArray(value)) return str(value[0]);
  return null;
};

function addressText(value: Json | undefined): string | null {
  if (!value) return null;
  if (typeof value === "string") return squash(value);
  if (Array.isArray(value)) return addressText(value[0]);
  if (typeof value === "object") {
    const parts = [value.streetAddress, value.addressLocality, value.addressRegion].map((p) => str(p ?? null));
    return parts.filter(Boolean).join(", ") || null;
  }
  return null;
}

function priceText(offers: Json | undefined): string | null {
  const offer = Array.isArray(offers) ? offers[0] : offers;
  if (!offer || typeof offer !== "object" || Array.isArray(offer)) return null;
  const price = str(offer.price ?? offer.lowPrice ?? null);
  if (price === null) return null;
  if (Number(price) === 0) return "free";
  const currency = str(offer.priceCurrency ?? null);
  return currency && currency !== "USD" ? `${price} ${currency}` : `$${price}`;
}

function readJsonLd(html: string): { events: PageEvent[]; places: PagePlace[] } {
  const events: PageEvent[] = [];
  const places: PagePlace[] = [];
  const blocks = html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const [, raw] of blocks) {
    let data: Json;
    try {
      data = JSON.parse(raw.replace(/^\s*<!--|-->\s*$/g, "").trim()) as Json;
    } catch {
      continue;
    }
    for (const node of walk(data)) {
      const types = typesOf(node);
      if (types.some((t) => /Event$/.test(t))) {
        const name = str(node.name);
        if (!name) continue;
        const location = Array.isArray(node.location) ? node.location[0] : node.location;
        const place = location && typeof location === "object" && !Array.isArray(location) ? location : null;
        events.push({
          name,
          start: str(node.startDate ?? null),
          end: str(node.endDate ?? null),
          venue: place ? str(place.name ?? null) : str(location ?? null),
          address: place ? addressText(place.address) : null,
          price: priceText(node.offers),
          url: str(node.url ?? null),
          status: str(node.eventStatus ?? null)?.replace(/^https?:\/\/schema\.org\//, "") ?? null,
        });
      } else if (node.openingHours || node.openingHoursSpecification) {
        const name = str(node.name);
        if (!name) continue;
        places.push({ name, hours: hoursText(node), address: addressText(node.address) });
      }
    }
  }
  return { events: dedupeBy(events, (e) => `${e.name}|${e.start}`).slice(0, 15), places: places.slice(0, 5) };
}

function hoursText(node: Record<string, Json>): string[] {
  const plain = ([] as Json[]).concat(node.openingHours ?? []).map((h) => str(h)).filter((h): h is string => Boolean(h));
  const specs = ([] as Json[]).concat(node.openingHoursSpecification ?? []).flatMap((spec) => {
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) return [];
    const days = ([] as Json[])
      .concat(spec.dayOfWeek ?? [])
      .map((d) => str(d)?.replace(/^https?:\/\/schema\.org\//, ""))
      .filter(Boolean)
      .join(", ");
    // "09:00:00" reads as "09:00".
    const time = (value: Json | undefined) => str(value ?? null)?.replace(/^(\d{1,2}:\d{2}):00$/, "$1") ?? null;
    const opens = time(spec.opens);
    const closes = time(spec.closes);
    return opens && closes ? [`${days || "Every day"} ${opens}-${closes}`] : [];
  });
  return [...plain, ...specs].slice(0, 10);
}

function dedupeBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// --- readable text --------------------------------------------------------------------

/** Elements whose content is never reading matter. */
const NOISE = /<(script|style|noscript|svg|template|iframe|object|canvas|select|button|form|nav|footer|aside|dialog)\b[\s\S]*?<\/\1>/gi;

function mainHtml(html: string): string {
  const withoutNoise = html.replace(/<!--[\s\S]*?-->/g, " ").replace(NOISE, " ");
  const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(withoutNoise)?.[1];
  if (main && squash(main).length > 200) return main;
  const body = /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(withoutNoise)?.[1];
  return body ?? withoutNoise;
}

export function htmlToText(html: string): string {
  const text = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|main|section|article|header|li|h[1-6]|tr|ul|ol|dl|table|caption|blockquote|pre|dd|dt|figure|figcaption|details|summary|address|time)>/gi, "\n")
    .replace(/<(td|th)\b[^>]*>/gi, " | ")
    .replace(/<[^>]+>/g, " ");
  const lines: string[] = [];
  for (const raw of decodeEntities(text).split("\n")) {
    const line = raw.replace(/[ \t\f\v\r ]+/g, " ").trim();
    if (!line || line === "-" || line === "|") continue;
    if (lines[lines.length - 1] === line) continue;
    lines.push(line);
  }
  return lines.join("\n");
}

function readLinks(html: string, baseUrl: string): PageLink[] {
  const links: PageLink[] = [];
  const seen = new Set<string>();
  for (const [, href, inner] of html.matchAll(/<a\b[^>]*href=["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const text = squash(inner).slice(0, 80);
    if (text.length < 3) continue;
    let url: URL;
    try {
      url = new URL(decodeEntities(href), baseUrl);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    url.hash = "";
    const key = url.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ text, url: key });
    if (links.length >= 40) break;
  }
  return links;
}

/** Reads an HTML page; plain text and JSON pass through as text. */
export function extractPage(body: string, contentType: string, baseUrl: string): PageSummary {
  if (!/html|xml/i.test(contentType)) {
    let text = body;
    if (/json/i.test(contentType)) {
      try {
        text = JSON.stringify(JSON.parse(body), null, 1);
      } catch {
        // Not valid JSON after all; keep it as it came.
      }
    }
    return { title: null, description: null, text: text.trim(), events: [], places: [], links: [] };
  }
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body)?.[1];
  const title = metaContent(body, ["og:title"]) ?? (titleTag ? squash(titleTag) : null);
  const description = metaContent(body, ["description", "og:description", "twitter:description"]);
  const { events, places } = readJsonLd(body);
  const main = mainHtml(body);
  return { title: title || null, description, text: htmlToText(main), events, places, links: readLinks(main, baseUrl) };
}

/**
 * The part of a page's text worth sending: the opening, then the passages
 * around the words being looked for, within `max` characters.
 */
export function excerpt(text: string, lookFor: string | null | undefined, max = 7000): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const words = (lookFor ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);
  if (words.length === 0) return { text: `${text.slice(0, max).trimEnd()}…`, truncated: true };

  const lines = text.split("\n");
  // The opening is always sent, so passages inside it are not repeated.
  const headLines = Math.min(lines.length, text.slice(0, Math.min(1500, max / 4)).split("\n").length - 1);
  const head = lines.slice(0, headLines).join("\n");
  const keep = new Set<number>();
  lines.forEach((line, i) => {
    const lower = line.toLowerCase();
    if (!words.some((w) => lower.includes(w))) return;
    for (let j = Math.max(headLines, i - 2); j <= Math.min(lines.length - 1, i + 3); j++) keep.add(j);
  });
  let out = head;
  let last = headLines - 1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    const piece = (i === last + 1 ? "\n" : "\n…\n") + lines[i];
    if (out.length + piece.length > max) return { text: `${out}\n…`, truncated: true };
    out += piece;
    last = i;
  }
  return { text: keep.size > 0 ? out : `${text.slice(0, max).trimEnd()}…`, truncated: true };
}
