import type { SupabaseClient } from "@supabase/supabase-js";
import { campusSource } from "@/lib/integrations/campus";
import { closeBy, osmSource, sameName } from "@/lib/integrations/osm";
import { placesSource } from "@/lib/integrations/places";
import { seedSource } from "@/lib/integrations/seed";
import {
  countOperational,
  retireUnseen,
  upsertActivities,
  type ActivityInput,
  type ActivitySource,
} from "@/lib/integrations/sources";
import { ticketmasterSource } from "@/lib/integrations/ticketmaster";

/**
 * Every source the catalog is built from, in order of trust: the hand-checked
 * sample first, then Google Places, OpenStreetMap, campus calendars and
 * Ticketmaster. A place that an earlier source already has (same name, within
 * 200 metres) is not added again by a later one, so the matcher never offers
 * the same museum twice.
 */
export const SOURCES: ActivitySource[] = [seedSource, placesSource, osmSource, campusSource, ticketmasterSource];

/** A run that returns fewer than this share of a source's places is treated as incomplete. */
const COMPLETE_SHARE = 0.6;

/** Drops places (not events) that an earlier source already lists. */
export function withoutKnownPlaces(items: ActivityInput[], known: ActivityInput[]): ActivityInput[] {
  const places = known.filter((k) => !k.startsAt);
  return items.filter(
    (item) => item.startsAt || !places.some((k) => sameName(k.title, item.title) && closeBy(k, item, 0.2)),
  );
}

export interface IngestOptions {
  /** Fetch and report, write nothing. */
  dryRun?: boolean;
  /** Only these sources (by name). */
  only?: string[];
}

export type IngestReport = Record<string, number | string>;

/** CLI and cron must agree on whether a refresh actually succeeded. */
export function hasIngestFailures(report: IngestReport): boolean {
  return Object.values(report).some((result) => typeof result === "string" && result.startsWith("failed:"));
}

/** Refreshes the catalog from every enabled source. Service role only. */
export async function ingestAll(adminDb: SupabaseClient | null, options: IngestOptions = {}): Promise<IngestReport> {
  const report: IngestReport = {};
  const fetched: ActivityInput[] = [];

  for (const source of SOURCES) {
    if (options.only && !options.only.includes(source.name)) continue;
    if (!source.enabled()) {
      report[source.name] = "skipped (no API key, or switched off)";
      continue;
    }
    const startedAt = new Date().toISOString();
    try {
      const items = withoutKnownPlaces(await source.fetch(), fetched);
      fetched.push(...items);
      if (options.dryRun || !adminDb) {
        report[source.name] = items.length;
        continue;
      }
      const written = await upsertActivities(adminDb, items);
      report[source.name] = written;

      if (source.retireMissing) {
        // Everything on offer now: this run's places plus any it did not see.
        const onOffer = await countOperational(adminDb, source.name);
        // A thin run (a server cut the answer short) must not close good places.
        if (written >= COMPLETE_SHARE * onOffer) {
          const retired = await retireUnseen(adminDb, source.name, startedAt);
          if (retired > 0) report[`${source.name} retired`] = retired;
        } else {
          report[`${source.name} retired`] = "skipped (run looked incomplete)";
        }
      }
    } catch (err) {
      console.error(`ingest ${source.name} failed`, err);
      report[source.name] = `failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return report;
}
