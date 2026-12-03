/**
 * Web search for the companion, through Tavily (TAVILY_API_KEY) or Brave
 * Search (BRAVE_SEARCH_API_KEY), whichever key is set; Tavily first when both
 * are. Without either, the companion has no search tool and works from the
 * catalog and the pages it can open. Request and response shapes follow
 * each service's documentation.
 */

export type SearchProvider = "tavily" | "brave";
export type Recency = "day" | "week" | "month" | "year";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  published: string | null;
}

export function searchProvider(): SearchProvider | null {
  if (process.env.TAVILY_API_KEY?.trim()) return "tavily";
  if (process.env.BRAVE_SEARCH_API_KEY?.trim()) return "brave";
  return null;
}

const TIMEOUT_MS = 12_000;
const clip = (text: string, max: number) => {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};

interface TavilyResponse {
  results?: { title?: string; url?: string; content?: string; published_date?: string | null }[];
}

export function mapTavily(json: TavilyResponse): SearchResult[] {
  return (json.results ?? [])
    .filter((r) => r.url && r.title)
    .map((r) => ({ title: clip(r.title!, 160), url: r.url!, snippet: clip(r.content ?? "", 600), published: r.published_date ?? null }));
}

interface BraveResponse {
  web?: { results?: { title?: string; url?: string; description?: string; extra_snippets?: string[]; page_age?: string; age?: string }[] };
}

const stripTags = (text: string) => text.replace(/<[^>]+>/g, "");

export function mapBrave(json: BraveResponse): SearchResult[] {
  return (json.web?.results ?? [])
    .filter((r) => r.url && r.title)
    .map((r) => ({
      title: clip(stripTags(r.title!), 160),
      url: r.url!,
      snippet: clip(stripTags([r.description ?? "", ...(r.extra_snippets ?? []).slice(0, 2)].join(" ")), 600),
      published: r.page_age ?? r.age ?? null,
    }));
}

const BRAVE_FRESHNESS: Record<Recency, string> = { day: "pd", week: "pw", month: "pm", year: "py" };

export async function searchWeb(
  query: string,
  options: { maxResults?: number; recency?: Recency } = {},
): Promise<{ provider: SearchProvider; results: SearchResult[] }> {
  const provider = searchProvider();
  if (!provider) throw new Error("Web search is not set up (no TAVILY_API_KEY or BRAVE_SEARCH_API_KEY).");
  const count = Math.min(Math.max(options.maxResults ?? 6, 1), 10);

  if (provider === "tavily") {
    const res = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.TAVILY_API_KEY?.trim()}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        query,
        search_depth: "basic",
        max_results: count,
        topic: "general",
        country: "united states",
        include_answer: false,
        include_raw_content: false,
        ...(options.recency ? { time_range: options.recency } : {}),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`The search service answered with an error (${res.status}).`);
    return { provider, results: mapTavily((await res.json()) as TavilyResponse) };
  }

  const params = new URLSearchParams({
    q: query,
    count: String(count),
    country: "US",
    search_lang: "en",
    text_decorations: "false",
    ...(options.recency ? { freshness: BRAVE_FRESHNESS[options.recency] } : {}),
  });
  const res = await fetch(`https://api.search.brave.com/res/v1/web/search?${params.toString()}`, {
    headers: { Accept: "application/json", "X-Subscription-Token": process.env.BRAVE_SEARCH_API_KEY?.trim() ?? "" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`The search service answered with an error (${res.status}).`);
  return { provider, results: mapBrave((await res.json()) as BraveResponse) };
}
