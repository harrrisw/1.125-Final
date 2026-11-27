import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * A stand-in for the Supabase client that runs against the real migrations in
 * PGlite, so the app's own server code (routes, the confirm gate, telemetry)
 * can be tested with the database rules switched on.
 *
 * Each call runs in its own transaction as one role, the way one request to
 * Supabase does: "authenticated" with a signed-in user for a session client,
 * "service_role" for the admin client. Only the query shapes the server code
 * uses are supported: select / insert / upsert (ignoring duplicates) / update /
 * delete with eq, neq and lt, single and maybeSingle, and rpc with named
 * arguments.
 */

const read = (relative: string) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

/** Runs one migration file again, to check it is safe to re-run. */
export async function runMigration(db: PGlite, file: string): Promise<void> {
  await db.exec(read(`../../supabase/migrations/${file}`));
}

export async function createDatabase(): Promise<PGlite> {
  const db = new PGlite({ extensions: { vector } });
  await db.exec(read("./supabase-stub.sql"));
  for (const migration of [
    "0001_init.sql",
    "0002_itineraries.sql",
    "0003_social.sql",
    "0004_venue_details.sql",
    "0005_pilot.sql",
  ]) {
    await db.exec(read(`../../supabase/migrations/${migration}`));
  }
  return db;
}

export async function signUp(db: PGlite, email: string): Promise<string> {
  const res = await db.query<{ id: string }>(
    "insert into auth.users (email) values ($1) returning id",
    [email],
  );
  return res.rows[0].id;
}

type Role = "authenticated" | "service_role";

export interface ClientOptions {
  role: Role;
  userId: string | null;
  /** While this returns true, every call fails the way a lost connection does. */
  offline?: () => boolean;
}

interface DbError {
  code: string;
  message: string;
}
type Result = { data: unknown; error: null } | { data: null; error: DbError };

const OFFLINE: Result = { data: null, error: { code: "", message: "TypeError: fetch failed" } };

function toError(err: unknown): DbError {
  const e = err as { code?: string; message?: string };
  return { code: e.code ?? "", message: e.message ?? String(err) };
}

/** Objects go in as JSON (for jsonb columns); everything else as is. */
function toParam(value: unknown): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)) {
    return JSON.stringify(value);
  }
  return value;
}

/** Supabase returns timestamps as strings, not Date objects. */
function fromRow(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]),
  );
}

async function run(
  db: PGlite,
  opts: ClientOptions,
  sql: string,
  params: unknown[],
): Promise<Record<string, unknown>[]> {
  return db.transaction(async (tx) => {
    await tx.exec(`set local role ${opts.role}`);
    await tx.query("select set_config('request.jwt.claim.sub', $1, true)", [opts.userId ?? ""]);
    const res = await tx.query<Record<string, unknown>>(sql, params);
    return res.rows.map(fromRow);
  });
}

type Op = "select" | "insert" | "update" | "delete";

class Query implements PromiseLike<Result> {
  private filters: { column: string; op: string; value: unknown }[] = [];
  private columns = "*";
  private returning: string | null = null;
  private mode: "many" | "single" | "maybeSingle" = "many";

  constructor(
    private db: PGlite,
    private opts: ClientOptions,
    private table: string,
    private op: Op,
    private values?: Record<string, unknown> | Record<string, unknown>[],
    private ignoreDuplicates = false,
  ) {}

  select(columns = "*"): this {
    if (this.op === "select") this.columns = columns;
    else this.returning = columns;
    return this;
  }
  eq(column: string, value: unknown): this {
    this.filters.push({ column, op: "=", value });
    return this;
  }
  neq(column: string, value: unknown): this {
    this.filters.push({ column, op: "<>", value });
    return this;
  }
  lt(column: string, value: unknown): this {
    this.filters.push({ column, op: "<", value });
    return this;
  }
  single(): this {
    this.mode = "single";
    return this;
  }
  maybeSingle(): this {
    this.mode = "maybeSingle";
    return this;
  }

  then<A = Result, B = never>(
    onFulfilled?: ((value: Result) => A | PromiseLike<A>) | null,
    onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): PromiseLike<A | B> {
    return this.execute().then(onFulfilled, onRejected);
  }

  private build(): { sql: string; params: unknown[] } {
    const params: unknown[] = [];
    const param = (value: unknown) => {
      params.push(toParam(value));
      return `$${params.length}`;
    };
    const where = () =>
      this.filters.length === 0
        ? ""
        : ` where ${this.filters.map((f) => `"${f.column}" ${f.op} ${param(f.value)}`).join(" and ")}`;
    const returning = this.returning ? ` returning ${this.returning}` : "";
    const table = `public.${this.table}`;

    switch (this.op) {
      case "select":
        return { sql: `select ${this.columns} from ${table}${where()}`, params };
      case "insert": {
        const rows = Array.isArray(this.values) ? this.values : [this.values ?? {}];
        const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
        const tuples = rows.map(
          (r) => `(${keys.map((k) => (k in r ? param(r[k]) : "default")).join(", ")})`,
        );
        const cols = keys.map((k) => `"${k}"`).join(", ");
        const conflict = this.ignoreDuplicates ? " on conflict do nothing" : "";
        return {
          sql: `insert into ${table} (${cols}) values ${tuples.join(", ")}${conflict}${returning}`,
          params,
        };
      }
      case "update": {
        const set = Object.entries(this.values as Record<string, unknown>)
          .map(([k, v]) => `"${k}" = ${param(v)}`)
          .join(", ");
        return { sql: `update ${table} set ${set}${where()}${returning}`, params };
      }
      case "delete":
        return { sql: `delete from ${table}${where()}${returning}`, params };
    }
  }

  private async execute(): Promise<Result> {
    if (this.opts.offline?.()) return OFFLINE;
    const { sql, params } = this.build();
    try {
      const rows = await run(this.db, this.opts, sql, params);
      if (this.mode === "single") {
        return rows.length === 1
          ? { data: rows[0], error: null }
          : { data: null, error: { code: "PGRST116", message: `expected 1 row, got ${rows.length}` } };
      }
      if (this.mode === "maybeSingle") {
        return rows.length <= 1
          ? { data: rows[0] ?? null, error: null }
          : { data: null, error: { code: "PGRST116", message: `expected 0 or 1 rows, got ${rows.length}` } };
      }
      const wantsRows = this.op === "select" || this.returning !== null;
      return { data: wantsRows ? rows : null, error: null };
    } catch (err) {
      return { data: null, error: toError(err) };
    }
  }
}

/** Whether a public function returns a set of rows, which Supabase hands back as an array. */
const returnsSet = new WeakMap<PGlite, Map<string, boolean>>();
async function isSetReturning(db: PGlite, fn: string): Promise<boolean> {
  const known = returnsSet.get(db) ?? new Map<string, boolean>();
  returnsSet.set(db, known);
  if (!known.has(fn)) {
    const res = await db.query<{ proretset: boolean }>(
      "select p.proretset from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = $1 limit 1",
      [fn],
    );
    known.set(fn, res.rows[0]?.proretset ?? false);
  }
  return known.get(fn) as boolean;
}

export function fakeSupabase(db: PGlite, opts: ClientOptions): SupabaseClient {
  const client = {
    from: (table: string) => ({
      select: (columns?: string) => new Query(db, opts, table, "select").select(columns),
      insert: (values: Record<string, unknown> | Record<string, unknown>[]) =>
        new Query(db, opts, table, "insert", values),
      // Only the form the app uses: insert, skipping rows that already exist.
      upsert: (values: Record<string, unknown>, options?: { ignoreDuplicates?: boolean }) => {
        if (!options?.ignoreDuplicates) throw new Error("harness: upsert needs ignoreDuplicates");
        return new Query(db, opts, table, "insert", values, true);
      },
      update: (values: Record<string, unknown>) => new Query(db, opts, table, "update", values),
      delete: () => new Query(db, opts, table, "delete"),
    }),
    async rpc(fn: string, args: Record<string, unknown> = {}): Promise<Result> {
      if (opts.offline?.()) return OFFLINE;
      const keys = Object.keys(args);
      const named = keys.map((k, i) => `${k} => $${i + 1}`).join(", ");
      try {
        const params = keys.map((k) => toParam(args[k]));
        if (await isSetReturning(db, fn)) {
          const rows = await run(db, opts, `select to_jsonb(t) as r from public.${fn}(${named}) as t`, params);
          return { data: rows.map((row) => row.r), error: null };
        }
        const rows = await run(db, opts, `select to_jsonb(public.${fn}(${named})) as r`, params);
        return { data: rows[0]?.r ?? null, error: null };
      } catch (err) {
        return { data: null, error: toError(err) };
      }
    },
  };
  return client as unknown as SupabaseClient;
}
