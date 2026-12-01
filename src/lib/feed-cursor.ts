// src/lib/feed-cursor.ts
//
// The cursor form of GET /v1/feed (NOR-641, openspec/changes/feed-cursor,
// revision 6). A consumer sends `after_id` to start a walk, or `after_id` plus
// `through_id` to continue one, and reads the caller's whole visible stream in
// increasing id order up to an end point the server fixes when the walk
// starts. The route (src/routes/feed.ts) only dispatches here; the list path
// without `after_id` is untouched.
//
// Why it is shaped this way:
// - Exactly ONE SQL statement per cursor request. The completeness boundary
//   (feed_history), the scoped end point (on a start) and `limit + 1` rows
//   come from one statement, so they come from one snapshot: a prune or an
//   insert cannot land between reading the boundary and reading the rows.
// - The end point is computed under the caller's own owner-visibility
//   condition, the same `a.owner_id = ?` the list path uses in scoped modes,
//   so no table-wide maximum, minimum or count reaches a scoped caller.
// - `done` comes from reading `limit + 1` visible rows within the bound, not
//   from a count.
// - Parameters are parsed from the raw query string with URLSearchParams, so a
//   repeated parameter is seen after percent-decoding and rejected, never
//   resolved by "first value wins"; ids accept digits only (no parseInt
//   coercion) and stop at 2^53 - 1 so every id stays exact in JSON.
// - Filters and paging are rejected by presence, empty value included: the
//   cursor takes none, so a stored position means the same thing on every call.
// - A missing boundary row (or table) is a 503, never `gap: false`.
// - `complete_from_id` is read inside the statement and only its comparison
//   with `after_id` (`gap`) is returned.

import type { ApiError, ApiResponse } from "../types";
import { parsePagination } from "./db";
import { error, success } from "./utils";

/** Largest id the cursor accepts: 2^53 - 1, the largest exact JSON integer. */
export const MAX_CURSOR_ID = Number.MAX_SAFE_INTEGER;

/** Parameters the cursor refuses, by presence, because it takes no filters. */
export const CURSOR_FORBIDDEN_PARAMS = [
  "agent_id",
  "event_type",
  "since",
  "page",
  "sort",
] as const;

export interface CursorRequest {
  afterId: number;
  throughId: number | null;
  limit: number;
}

export type CursorParse =
  | { ok: true; request: CursorRequest }
  | { ok: false; message: string };

export interface FeedEvent {
  id: number;
  event_type: string;
  actor_id: string | null;
  target_type: string;
  target_id: string;
  detail: unknown;
  created_at: string;
  actor_name: string | null;
}

export interface FeedCursor {
  after_id: number;
  through_id: number;
  last_id: number;
  done: boolean;
  gap: boolean;
}

export type CursorOutcome =
  | {
      status: 200;
      body: ApiResponse<{ events: FeedEvent[]; cursor: FeedCursor }>;
    }
  | { status: 400 | 503; body: ApiError };

/** One row of the cursor statement: the two cursor columns plus one event, or
 * the two cursor columns and NULL event columns when the page is empty. */
interface CursorRow {
  cursor_boundary: number;
  cursor_through_id: number;
  id: number | null;
  event_type: string;
  actor_id: string | null;
  target_type: string;
  target_id: string;
  detail: unknown;
  created_at: string;
  actor_name: string | null;
}

/** True when the request uses the cursor form (either cursor parameter is
 * present, with any value, including an empty one). */
export function isCursorRequest(params: URLSearchParams): boolean {
  return params.has("after_id") || params.has("through_id");
}

type IdParse =
  | { ok: true; value: number | null }
  | { ok: false; message: string };

function parseId(params: URLSearchParams, name: string): IdParse {
  const values = params.getAll(name);
  if (values.length === 0) return { ok: true, value: null };
  if (values.length > 1) {
    return { ok: false, message: `${name} may appear only once` };
  }
  const raw = values[0];
  const invalid = `${name} must be a base-10 integer written with digits only, from 0 to ${MAX_CURSOR_ID}`;
  if (!/^[0-9]+$/.test(raw)) return { ok: false, message: invalid };
  // Any digit string above 2^53 - 1 rounds to a double >= 2^53, so this
  // comparison is exact at the edge.
  const value = Number(raw);
  if (value > MAX_CURSOR_ID) return { ok: false, message: invalid };
  return { ok: true, value };
}

/** Validate a cursor request. Every rule here is a 400 in the route. */
export function parseCursorRequest(params: URLSearchParams): CursorParse {
  const after = parseId(params, "after_id");
  if (!after.ok) return after;
  const through = parseId(params, "through_id");
  if (!through.ok) return through;
  if (after.value === null) {
    return { ok: false, message: "through_id requires after_id" };
  }
  for (const name of CURSOR_FORBIDDEN_PARAMS) {
    if (params.has(name)) {
      return {
        ok: false,
        message: `${name} cannot be used with after_id: the cursor reads the whole visible stream and takes no filters`,
      };
    }
  }
  if (through.value !== null && through.value < after.value) {
    return {
      ok: false,
      message: "through_id must be greater than or equal to after_id",
    };
  }
  // `limit` as on the list path: parsePagination's 1..50, default 20.
  const rawLimit = params.get("limit");
  const parsed = parsePagination(
    rawLimit === null ? {} : { limit: rawLimit },
  ).limit;
  // parsePagination yields NaN for a non-numeric limit; the cursor needs a
  // number to read `limit + 1` rows, so it uses the default there.
  const limit = Number.isNaN(parsed) ? 20 : parsed;
  return {
    ok: true,
    request: { afterId: after.value, throughId: through.value, limit },
  };
}

/** Build the single statement for a cursor request. `ownerId` is the
 * requester's owner in scoped modes and null in unscoped modes. */
export function buildCursorStatement(
  request: CursorRequest,
  ownerId: string | null,
): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  let visibleWhere = "al.id > ?";
  params.push(request.afterId);
  if (ownerId !== null) {
    visibleWhere += " AND a.owner_id = ?";
    params.push(ownerId);
  }
  let endpoint: string;
  if (request.throughId === null) {
    // Start: the greatest visible id above after_id, or after_id itself.
    endpoint = "SELECT COALESCE(MAX(id), ?) AS through_id FROM visible";
    params.push(request.afterId);
  } else {
    // Continue: the caller's value, used only as an upper bound on ids.
    visibleWhere += " AND al.id <= ?";
    params.push(request.throughId);
    endpoint = "SELECT ? AS through_id";
    params.push(request.throughId);
  }
  params.push(request.limit + 1);
  const sql = `WITH boundary AS (
  SELECT complete_from_id FROM feed_history WHERE id = 1
),
visible AS (
  SELECT al.id, al.event_type, al.actor_id, al.target_type, al.target_id, al.detail, al.created_at,
         a.name AS actor_name
  FROM audit_log al
  LEFT JOIN agents a ON al.actor_id = a.id
  WHERE ${visibleWhere}
),
endpoint AS (
  ${endpoint}
),
page AS (
  SELECT visible.* FROM visible, endpoint
  WHERE visible.id <= endpoint.through_id
  ORDER BY visible.id ASC
  LIMIT ?
)
SELECT boundary.complete_from_id AS cursor_boundary, endpoint.through_id AS cursor_through_id,
       page.id, page.event_type, page.actor_id, page.target_type, page.target_id, page.detail,
       page.created_at, page.actor_name
FROM boundary
CROSS JOIN endpoint
LEFT JOIN page ON 1 = 1
ORDER BY page.id ASC`;
  return { sql, params };
}

/** The list path's detail decoding: JSON when it parses, the string otherwise. */
export function decodeDetail(detail: unknown): unknown {
  if (detail && typeof detail === "string") {
    try {
      return JSON.parse(detail);
    } catch {
      return detail;
    }
  }
  return detail ?? null;
}

function isMissingBoundaryTable(err: unknown): boolean {
  return (
    err instanceof Error && err.message.includes("no such table: feed_history")
  );
}

function boundaryMissing(): CursorOutcome {
  return {
    status: 503,
    body: error(
      "INTERNAL_ERROR",
      "The feed completeness boundary (feed_history) is missing, so the cursor cannot report gaps; it is unavailable until its migration is applied",
      503,
    ).body,
  };
}

// SQLite ids are signed 64-bit; a JavaScript number is exact only up to
// MAX_CURSOR_ID. An id beyond it would be rounded in the response and the
// server's own through_id would then be refused by the parser on the next
// request, so the cursor fails closed rather than return an id it cannot honour.
function idOutOfRange(): CursorOutcome {
  return {
    status: 503,
    body: error(
      "INTERNAL_ERROR",
      `An event id exceeds ${MAX_CURSOR_ID}, the largest id the cursor can represent exactly; the cursor is unavailable for this range`,
      503,
    ).body,
  };
}

/** Answer one cursor request with exactly one SQL statement. */
export async function readFeedCursor(
  db: D1Database,
  params: URLSearchParams,
  ownerId: string | null,
): Promise<CursorOutcome> {
  const parsed = parseCursorRequest(params);
  if (!parsed.ok) {
    return {
      status: 400,
      body: error("VALIDATION_ERROR", parsed.message, 400).body,
    };
  }
  const request = parsed.request;
  const statement = buildCursorStatement(request, ownerId);

  let rows: CursorRow[];
  try {
    const result = await db
      .prepare(statement.sql)
      .bind(...statement.params)
      .all<CursorRow>();
    rows = result.results;
  } catch (err) {
    if (isMissingBoundaryTable(err)) return boundaryMissing();
    throw err;
  }
  // With the boundary row present the statement always yields at least one
  // row (the LEFT JOIN keeps it when the page is empty); no row means none.
  if (rows.length === 0) return boundaryMissing();

  const boundary = Number(rows[0].cursor_boundary);
  const throughId = Number(rows[0].cursor_through_id);
  const eventRows = rows.filter((row) => row.id !== null);
  if (
    !Number.isSafeInteger(boundary) ||
    !Number.isSafeInteger(throughId) ||
    eventRows.some((row) => !Number.isSafeInteger(Number(row.id)))
  ) {
    return idOutOfRange();
  }
  const page = eventRows.slice(0, request.limit);
  const events: FeedEvent[] = page.map((row) => ({
    id: Number(row.id),
    event_type: row.event_type,
    actor_id: row.actor_id,
    target_type: row.target_type,
    target_id: row.target_id,
    detail: decodeDetail(row.detail),
    created_at: row.created_at,
    actor_name: row.actor_name,
  }));
  const cursor: FeedCursor = {
    after_id: request.afterId,
    through_id: throughId,
    last_id: events.length > 0 ? events[events.length - 1].id : request.afterId,
    done: eventRows.length <= request.limit,
    gap: request.afterId < boundary,
  };
  return { status: 200, body: success({ events, cursor }) };
}
