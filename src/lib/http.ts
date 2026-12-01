/**
 * Reads a request's JSON body in a route handler. Returns null when there is
 * no body or it is not JSON, so the route's schema check answers with a 400.
 *
 * NUL characters are removed from every string. Postgres cannot store them in
 * text or jsonb, so one pasted into a message would otherwise fail the insert
 * and the request would end in a server error (tests/db/stress.test.ts).
 */
export async function readJson(request: Request): Promise<unknown> {
  try {
    return JSON.parse(await request.text(), (_key, value: unknown) =>
      typeof value === "string" && value.includes("\u0000") ? value.replaceAll("\u0000", "") : value,
    );
  } catch {
    return null;
  }
}

/** Postgres: a referenced row (here, a person or message) does not exist. */
export function isMissingReference(error: { code?: string } | null | undefined): boolean {
  return error?.code === "23503";
}
