import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { embed, toVectorLiteral } from "@/lib/embeddings";
import { OpeningHoursSchema } from "@/lib/matcher/visit";
import { SOCIAL_VALUES } from "@/lib/types";

/**
 * Activity ingestion. Every source (seed file, OpenStreetMap, campus
 * calendars, Google Places, Ticketmaster) produces the same ActivityInput
 * shape, so the matcher never knows or cares where an option came from.
 */

export const ACTIVITY_SOURCES = ["seed", "places", "ticketmaster", "campus", "osm"] as const;

export const ActivityInputSchema = z.object({
  source: z.enum(ACTIVITY_SOURCES),
  externalId: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  category: z.string().optional(),
  tags: z.array(z.string()).default([]),
  venueName: z.string().optional(),
  address: z.string().optional(),
  area: z.string().optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
  isPublicVenue: z.boolean().default(true),
  startsAt: z.string().optional(),
  endsAt: z.string().optional(),
  durationMinutes: z.number().int().positive().optional(),
  /** 1 = restful, 5 = intense. */
  energy: z.number().int().min(1).max(5).optional(),
  /** 1 = hushed, 5 = loud. */
  noise: z.number().int().min(1).max(5).optional(),
  groupFit: z.array(z.enum(SOCIAL_VALUES)).default(["solo", "small_group", "open"]),
  priceLevel: z.number().int().min(0).max(4).optional(),
  url: z.string().optional(),
  /** Regular hours in local time. Leave out when not known. */
  openingHours: OpeningHoursSchema.optional(),
  /** When the hours were last checked (ISO date or date-time). */
  hoursCheckedAt: z.string().optional(),
  /** A caveat about the hours, shown with them ("screening times vary"). */
  hoursNote: z.string().max(120).optional(),
  /** Closed places are kept in the catalog but never offered. */
  businessStatus: z.enum(["operational", "closed_temporarily", "closed_permanently"]).optional(),
});

export type ActivityInput = z.infer<typeof ActivityInputSchema>;

export interface ActivitySource {
  name: string;
  /** False when the source's API key is missing (or it is switched off), so ingest skips it quietly. */
  enabled(): boolean;
  fetch(): Promise<ActivityInput[]>;
  /**
   * Places this source no longer lists are retired (never offered again)
   * after a complete run. For sources that list everything they have each
   * time, such as OpenStreetMap; not for event feeds, whose past events
   * simply fall out of every time window.
   */
  retireMissing?: boolean;
}

/** The text an activity is embedded as, for interest matching. */
export function embeddingText(a: ActivityInput): string {
  return [a.title, a.description, a.category, a.tags.join(", "), a.area]
    .filter((part) => part && part.length > 0)
    .join(". ");
}

const EMBED_BATCH = 64;

/** Inserts or refreshes activities, keyed on (source, external_id). Service role only. */
export async function upsertActivities(
  adminDb: SupabaseClient,
  items: ActivityInput[],
): Promise<number> {
  let written = 0;
  for (let i = 0; i < items.length; i += EMBED_BATCH) {
    const batch = items.slice(i, i + EMBED_BATCH);
    const vectors = await embed(batch.map(embeddingText), "document");

    const { error } = await adminDb.from("activities").upsert(
      batch.map((a, j) => ({
        source: a.source,
        external_id: a.externalId,
        title: a.title,
        description: a.description ?? null,
        category: a.category ?? null,
        tags: a.tags,
        venue_name: a.venueName ?? null,
        address: a.address ?? null,
        area: a.area ?? null,
        lat: a.lat ?? null,
        lng: a.lng ?? null,
        is_public_venue: a.isPublicVenue,
        starts_at: a.startsAt ?? null,
        ends_at: a.endsAt ?? null,
        duration_minutes: a.durationMinutes ?? null,
        energy: a.energy ?? null,
        noise: a.noise ?? null,
        group_fit: a.groupFit,
        price_level: a.priceLevel ?? null,
        url: a.url ?? null,
        opening_hours: a.openingHours ?? null,
        hours_checked_at: a.hoursCheckedAt ?? null,
        hours_note: a.hoursNote ?? null,
        business_status: a.businessStatus ?? "operational",
        fetched_at: new Date().toISOString(),
        ...(vectors ? { embedding: toVectorLiteral(vectors[j]) } : {}),
      })),
      { onConflict: "source,external_id" },
    );
    if (error) throw new Error(`upsertActivities: ${error.message}`);
    written += batch.length;
  }
  return written;
}

/**
 * Marks as closed the places of one source that a run starting at `since`
 * did not write, so a place removed upstream stops being offered. Rows stay,
 * because saved plans and posts may point at them. Service role only.
 */
export async function retireUnseen(adminDb: SupabaseClient, source: string, since: string): Promise<number> {
  const { data, error } = await adminDb
    .from("activities")
    .update({ business_status: "closed_permanently" })
    .eq("source", source)
    .eq("business_status", "operational")
    .lt("fetched_at", since)
    .select("id");
  if (error) throw new Error(`retireUnseen: ${error.message}`);
  return (data ?? []).length;
}

/** How many of a source's places are on offer now. Service role only. */
export async function countOperational(adminDb: SupabaseClient, source: string): Promise<number> {
  const { count, error } = await adminDb
    .from("activities")
    .select("id", { count: "exact", head: true })
    .eq("source", source)
    .eq("business_status", "operational");
  if (error) throw new Error(`countOperational: ${error.message}`);
  return count ?? 0;
}
