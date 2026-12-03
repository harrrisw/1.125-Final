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
 * "service_role" for the admin client, "anon" for a visitor. Only the query
 * shapes the server code uses are supported: select (with an exact count, or
 * a head-only count) / insert / upsert / update / delete, filtered with eq,
 * neq, lt, gt, gte and in, ordered, limited or paged with range, single and maybeSingle, and
 * rpc with named arguments. A select can embed one level of a related
 * table, such as "id, title, itinerary_stops (id, seq)", found through its
 * foreign key and read under the same row rules.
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
    "0006_hardening.sql",
    "0007_live_sources.sql",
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

type Role = "authenticated" | "service_role" | "anon";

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
type Result = { data: unknown; error: null; count?: number | null } | { data: null; error: DbError; count?: null };

const OFFLINE: Result = { data: null, error: { code: "", message: "TypeError: fetch failed" } };

function toError(err: unknown): DbError {
  const e = err as { code?: string; message?: string };
  return { code: e.code ?? "", message: e.message ?? String(err) };
}

/** A Date, even when the global Date class has been swapped (evals/companion shifts the clock). */
const isDate = (v: unknown) => Object.prototype.toString.call(v) === "[object Date]";

/** Objects go in as JSON (for jsonb columns); everything else as is. */
function toParam(value: unknown): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value) && !isDate(value)) {
    return JSON.stringify(value);
  }
  return value;
}

/** Supabase returns timestamps as strings, not Date objects. */
function fromRow(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).map(([k, v]) => [k, isDate(v) ? (v as Date).toISOString() : v]),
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

/** Splits a select list on top-level commas: "a, b, child (x, y)" -> ["a", "b", "child (x, y)"]. */
function splitColumns(columns: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of columns) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      out.push(current.trim());
      current = "";
    } else current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

const EMBED = /^(\w+)\s*\(([^()]*)\)$/;

/** The foreign key from a child table to its parent, for embedding the child's rows. */
async function foreignKey(db: PGlite, child: string, parent: string): Promise<{ childColumn: string; parentColumn: string }> {
  const res = await db.query<{ child_column: string; parent_column: string }>(
    `select a.attname as child_column, b.attname as parent_column
       from pg_constraint k
       join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
       join pg_attribute b on b.attrelid = k.confrelid and b.attnum = k.confkey[1]
      where k.contype = 'f' and k.conrelid = ('public.' || $1)::regclass and k.confrelid = ('public.' || $2)::regclass
      limit 1`,
    [child, parent],
  );
  if (!res.rows[0]) throw new Error(`harness: no relationship between ${parent} and ${child}`);
  return { childColumn: res.rows[0].child_column, parentColumn: res.rows[0].parent_column };
}

/** Primary-key columns of a public table, for upserts without onConflict. */
const primaryKeys = new WeakMap<PGlite, Map<string, string[]>>();
async function primaryKeyOf(db: PGlite, table: string): Promise<string[]> {
  const known = primaryKeys.get(db) ?? new Map<string, string[]>();
  primaryKeys.set(db, known);
  if (!known.has(table)) {
    const res = await db.query<{ attname: string }>(
      `select a.attname from pg_index i
         join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
       where i.indrelid = ('public.' || $1)::regclass and i.indisprimary`,
      [table],
    );
    known.set(table, res.rows.map((r) => r.attname));
  }
  return known.get(table) as string[];
}

class Query implements PromiseLike<Result> {
  private filters: { column: string; op: string; value: unknown }[] = [];
  private columns = "*";
  private returning: string | null = null;
  private mode: "many" | "single" | "maybeSingle" = "many";
  private orders: { column: string; ascending: boolean }[] = [];
  private max: number | null = null;
  private skip = 0;
  private counting: { head: boolean } | null = null;
  private conflictKeys: string[] | null = null;
  /** The select list with embedded tables expanded into subqueries. */
  private selectList: string | null = null;

  constructor(
    private db: PGlite,
    private opts: ClientOptions,
    private table: string,
    private op: Op,
    private values?: Record<string, unknown> | Record<string, unknown>[],
    private conflict: { ignore: boolean; on?: string } | null = null,
  ) {}

  select(columns = "*", options?: { count?: "exact"; head?: boolean }): this {
    if (this.op === "select") this.columns = columns;
    else this.returning = columns;
    if (options?.count) this.counting = { head: options.head ?? false };
    return this;
  }
  gt(column: string, value: unknown): this {
    this.filters.push({ column, op: ">", value });
    return this;
  }
  gte(column: string, value: unknown): this {
    this.filters.push({ column, op: ">=", value });
    return this;
  }
  in(column: string, values: unknown[]): this {
    this.filters.push({ column, op: "in", value: values });
    return this;
  }
  order(column: string, options?: { ascending?: boolean }): this {
    this.orders.push({ column, ascending: options?.ascending ?? true });
    return this;
  }
  limit(n: number): this {
    this.max = n;
    return this;
  }
  /** Rows from..to, both included, as Supabase pages through results. */
  range(from: number, to: number): this {
    this.skip = Math.max(0, Math.floor(from));
    this.max = Math.max(0, Math.floor(to) - this.skip + 1);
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
        : ` where ${this.filters
            .map((f) =>
              f.op === "in"
                ? `"${f.column}"::text = any(${param((f.value as unknown[]).map(String))}::text[])`
                : `"${f.column}" ${f.op} ${param(f.value)}`,
            )
            .join(" and ")}`;
    const order =
      this.orders.length === 0
        ? ""
        : ` order by ${this.orders.map((o) => `"${o.column}" ${o.ascending ? "asc" : "desc"}`).join(", ")}`;
    const limit =
      (this.max === null ? "" : ` limit ${Math.max(0, Math.floor(this.max))}`) + (this.skip > 0 ? ` offset ${this.skip}` : "");
    const returning = this.returning ? ` returning ${this.returning}` : "";
    const table = `public.${this.table}`;

    switch (this.op) {
      case "select":
        return { sql: `select ${this.selectList ?? this.columns} from ${table} as t${where()}${order}${limit}`, params };
      case "insert": {
        const rows = Array.isArray(this.values) ? this.values : [this.values ?? {}];
        const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
        const tuples = rows.map(
          (r) => `(${keys.map((k) => (k in r ? param(r[k]) : "default")).join(", ")})`,
        );
        const cols = keys.map((k) => `"${k}"`).join(", ");
        const target = this.conflict?.on
          ? this.conflict.on.split(",").map((c) => `"${c.trim()}"`).join(", ")
          : (this.conflictKeys ?? []).map((c) => `"${c}"`).join(", ");
        const updates = keys.map((k) => `"${k}" = excluded."${k}"`).join(", ");
        const conflict = !this.conflict
          ? ""
          : this.conflict.ignore
            ? " on conflict do nothing"
            : ` on conflict (${target}) do update set ${updates}`;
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
    try {
      if (this.conflict && !this.conflict.ignore && !this.conflict.on) {
        this.conflictKeys = await primaryKeyOf(this.db, this.table);
      }
      if (this.op === "select" && this.columns.includes("(")) {
        const parts: string[] = [];
        for (const column of splitColumns(this.columns)) {
          const embed = EMBED.exec(column);
          if (!embed) {
            parts.push(column === "*" ? "t.*" : `t.${column}`);
            continue;
          }
          const [, child, inner] = embed;
          const fk = await foreignKey(this.db, child, this.table);
          const fields = splitColumns(inner).map((c) => `'${c}', c."${c}"`).join(", ");
          parts.push(
            `(select coalesce(jsonb_agg(jsonb_build_object(${fields})), '[]'::jsonb) from public.${child} c where c."${fk.childColumn}" = t."${fk.parentColumn}") as "${child}"`,
          );
        }
        this.selectList = parts.join(", ");
      }
      const { sql, params } = this.build();
      if (this.counting) {
        const counted = await run(this.db, this.opts, `select count(*)::int as n from (${sql}) as q`, params);
        const count = Number(counted[0]?.n ?? 0);
        if (this.counting.head) return { data: null, error: null, count };
        const rows = await run(this.db, this.opts, sql, params);
        return { data: rows, error: null, count };
      }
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
      select: (columns?: string, options?: { count?: "exact"; head?: boolean }) =>
        new Query(db, opts, table, "select").select(columns, options),
      insert: (values: Record<string, unknown> | Record<string, unknown>[]) =>
        new Query(db, opts, table, "insert", values),
      upsert: (
        values: Record<string, unknown> | Record<string, unknown>[],
        options?: { ignoreDuplicates?: boolean; onConflict?: string },
      ) =>
        new Query(db, opts, table, "insert", values, {
          ignore: options?.ignoreDuplicates ?? false,
          on: options?.onConflict,
        }),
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
