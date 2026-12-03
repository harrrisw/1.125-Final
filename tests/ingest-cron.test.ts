import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/cron/ingest/route";
import { createAdminClient } from "@/lib/db/admin";
import { ingestAll } from "@/lib/integrations/catalog";

vi.mock("@/lib/db/admin", () => ({ createAdminClient: vi.fn(() => ({})) }));
vi.mock("@/lib/integrations/catalog", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/integrations/catalog")>(),
  ingestAll: vi.fn(),
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

const request = () => new Request("https://offhours.example/api/cron/ingest", {
  headers: { authorization: "Bearer test-cron-secret" },
});

describe("catalog refresh cron", () => {
  it("returns a failure status and the source report when one source fails", async () => {
    vi.stubEnv("CRON_SECRET", "test-cron-secret");
    const report = { seed: 17, osm: "failed: No Overpass server answered", campus: 20 };
    vi.mocked(ingestAll).mockResolvedValue(report);
    const response = await GET(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, report });
  });

  it("accepts empty or disabled sources as a successful refresh", async () => {
    vi.stubEnv("CRON_SECRET", "test-cron-secret");
    const report = { seed: 17, osm: 0, places: "skipped (no API key, or switched off)" };
    vi.mocked(ingestAll).mockResolvedValue(report);
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, report });
  });

  it("does not run ingestion without the configured cron secret", async () => {
    vi.stubEnv("CRON_SECRET", "different-secret");
    expect((await GET(request())).status).toBe(401);
    expect(ingestAll).not.toHaveBeenCalled();
    expect(createAdminClient).not.toHaveBeenCalled();
  });
});
