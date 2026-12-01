// tests/integration/feed-cursor.test.ts
//
// The feed cursor (NOR-641, openspec/changes/feed-cursor, revision 6), driven
// through the production app with app.fetch() over the better-sqlite3 D1
// adapter and the real migration list (tests/integration/_fixtures.ts).
//
// Cases T1-01 .. T1-30 are an independent reviewer's adversarial cases, one
// test (or one describe) per case, named by number so they can be counted.
// Cases P-.. are the proposal's "Tests the implementation must carry" that
// the T1 cases do not already cover.
//
// Why the suite looks the way it does: response content alone cannot prove
// the guarantee. The suite counts the SQL statements a request EXECUTES
// (D1Adapter.executed), interleaves inserts and prunes between statements
// (D1Adapter.beforeExecute), runs the real migration file, compares the list
// path against an oracle of the pre-change query, drives the existing CLI
// client, and runs a consumer that follows the documented walk and refuses to
// store a position after any gap.

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import app from "../../src/index";
import type { Env } from "../../src/types";
import { parsePagination } from "../../src/lib/db";
import {
  buildCursorStatement,
  decodeDetail,
  parseCursorRequest,
  readFeedCursor,
} from "../../src/lib/feed-cursor";
import migration0018 from "../../migrations/0018_feed_history.sql?raw";
import vitestConfig from "../../vitest.config";
import { applyMigrationsSync, createTestEnv, type TestEnv } from "./_fixtures";

type Mode = "fleet" | "company" | "community";

const KEY_A = "mycelia_live_" + "a".repeat(64);
const KEY_B = "mycelia_live_" + "b".repeat(64);
const KEY_OBS = "mycelia_obs_" + "c".repeat(64);
const KEY_SUSPENDED = "mycelia_live_" + "d".repeat(64);
const AGENT_A = "agent-a-0000-0000";
const AGENT_B = "agent-b-0000-0000";
const MAX_ID = 9007199254740991;

interface Cursor {
  after_id: number;
  through_id: number;
  last_id: number;
  done: boolean;
  gap: boolean;
}
interface EventShape {
  id: number;
  [key: string]: unknown;
}
interface Pagination {
  page: number;
  limit: number;
  total: number;
  has_more: boolean;
}
interface Body {
  ok: boolean;
  data?: { events: EventShape[]; cursor?: Cursor; pagination?: Pagination };
  error?: { code: string; message: string };
  meta?: { request_id: string; timestamp: string };
}
interface Reply {
  status: number;
  body: Body;
  text: string;
  headers: Record<string, string>;
}

// Every response this file produces, for the global complete_from_id scan.
const seen: Reply[] = [];

async function sha256(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** The auth middleware's prefix: up to the second underscore, plus 8. */
function keyPrefix(key: string): string {
  return key.substring(0, key.indexOf("_", key.indexOf("_") + 1) + 1 + 8);
}

async function insertAgent(
  env: TestEnv,
  id: string,
  owner: string,
  key: string,
  status = "active",
): Promise<void> {
  const ts = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO agents (id, name, owner_id, api_key_hash, key_prefix, trust_score, status, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, 0.7, ?, ?, ?)`,
  )
    .bind(
      id,
      "name-" + id,
      owner,
      await sha256(key),
      keyPrefix(key),
      status,
      ts,
      ts,
    )
    .run();
}

interface Fixture {
  env: TestEnv;
  mode: Mode;
}

async function makeFixture(mode: Mode = "fleet"): Promise<Fixture> {
  const env = createTestEnv();
  applyMigrationsSync(env);
  await insertAgent(env, AGENT_A, "owner-a", KEY_A);
  await insertAgent(env, AGENT_B, "owner-b", KEY_B);
  return { env, mode };
}

function insertEvent(
  fx: Fixture,
  id: number | null,
  actor: string | null,
  options: {
    eventType?: string;
    createdAt?: string;
    detail?: string | null;
  } = {},
): number {
  const createdAt =
    options.createdAt ??
    new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + (id ?? 0) * 1000).toISOString();
  const info = fx.env.DB.db
    .prepare(
      `INSERT INTO audit_log (id, event_type, actor_id, target_type, target_id, detail, created_at)
       VALUES (?, ?, ?, 'request', ?, ?, ?)`,
    )
    .run(
      id,
      options.eventType ?? "e1",
      actor,
      "target-" + String(id),
      options.detail ?? null,
      createdAt,
    );
  return Number(info.lastInsertRowid);
}

function setBoundary(fx: Fixture, value: number): void {
  fx.env.DB.db
    .prepare("UPDATE feed_history SET complete_from_id = ? WHERE id = 1")
    .run(value);
}

function toEnv(fx: Fixture): Env {
  // The better-sqlite3 adapter and the mock KV implement only the D1/KV
  // surface the handlers call, so they are not the full Workers types; the
  // other integration suites pass them the same way (as an untyped object).
  return { ...fx.env, ENVIRONMENT: "test", MODE: fx.mode } as unknown as Env;
}

async function get(
  fx: Fixture,
  path: string,
  key: string | null = KEY_A,
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (key !== null) headers.Authorization = `Bearer ${key}`;
  const res = await app.fetch(
    new Request(`https://mycelia.test${path}`, { headers }),
    toEnv(fx),
  );
  const text = await res.text();
  const reply: Reply = {
    status: res.status,
    body: JSON.parse(text) as Body,
    text,
    headers: Object.fromEntries(res.headers.entries()),
  };
  seen.push(reply);
  return reply;
}

function ids(reply: Reply): number[] {
  return (reply.body.data?.events ?? []).map((e) => e.id);
}

function cursorOf(reply: Reply): Cursor {
  const cursor = reply.body.data?.cursor;
  if (!cursor) throw new Error(`no cursor in ${reply.text}`);
  return cursor;
}

function withoutMeta(body: Body): Omit<Body, "meta"> {
  const { meta: _meta, ...rest } = body;
  return rest;
}

function isFeedRead(sql: string): boolean {
  const head = sql.trim().slice(0, 6).toUpperCase();
  return (
    (head.startsWith("SELECT") || head.startsWith("WITH")) &&
    (sql.includes("audit_log") || sql.includes("feed_history"))
  );
}

function feedReads(fx: Fixture): string[] {
  return fx.env.DB.executed.filter(isFeedRead);
}

/**
 * The documented consumer: start at the stored position, continue with
 * last_id and the returned through_id until done, OR every gap, and store
 * through_id only when the walk is complete and saw no gap. `between` runs
 * after every call (a concurrent writer or pruner).
 */
interface WalkResult {
  ids: number[];
  stored: number;
  certified: boolean;
  calls: number;
}
async function walk(
  fx: Fixture,
  stored: number,
  limit: number,
  between: () => void = () => undefined,
): Promise<WalkResult> {
  const got: number[] = [];
  let gapSeen = false;
  let reply = await get(fx, `/v1/feed?after_id=${stored}&limit=${limit}`);
  let calls = 1;
  for (;;) {
    expect(reply.status).toBe(200);
    const cursor = cursorOf(reply);
    got.push(...ids(reply));
    gapSeen = gapSeen || cursor.gap;
    between();
    if (cursor.done) {
      const certified = !gapSeen;
      return {
        ids: got,
        stored: certified ? cursor.through_id : stored,
        certified,
        calls,
      };
    }
    if (calls > 10_000) throw new Error("walk did not end");
    reply = await get(
      fx,
      `/v1/feed?after_id=${cursor.last_id}&through_id=${cursor.through_id}&limit=${limit}`,
    );
    calls++;
  }
}

/**
 * Oracle for the list path: the pre-change handler's two statements and its
 * mapping, copied from src/routes/feed.ts at the commit before this change.
 * The list path must answer exactly this for every query.
 */
function legacyOracle(
  fx: Fixture,
  query: string,
): { events: unknown[]; pagination: Pagination } {
  const sp = new URLSearchParams(query);
  const flat: Record<string, string> = {};
  for (const [k, v] of sp) if (!(k in flat)) flat[k] = v;
  const pagination = parsePagination(flat);
  pagination.limit = Math.min(pagination.limit, 100);
  let where = "WHERE 1=1";
  const params: unknown[] = [];
  if (fx.mode !== "community") {
    where += " AND a.owner_id = ?";
    params.push("owner-a");
  }
  if (flat.agent_id) {
    where += " AND al.actor_id = ?";
    params.push(flat.agent_id);
  }
  if (flat.event_type) {
    where += " AND al.event_type = ?";
    params.push(flat.event_type);
  }
  if (flat.since) {
    where += " AND al.created_at >= ?";
    params.push(flat.since);
  }
  const offset = (pagination.page - 1) * pagination.limit;
  const rows = fx.env.DB.db
    .prepare(
      `SELECT al.id, al.event_type, al.actor_id, al.target_type, al.target_id, al.detail, al.created_at,
            a.name AS actor_name
     FROM audit_log al
     LEFT JOIN agents a ON al.actor_id = a.id
     ${where}
     ORDER BY al.created_at DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, pagination.limit, offset) as Array<Record<string, unknown>>;
  const count = fx.env.DB.db
    .prepare(
      `SELECT COUNT(*) as count FROM audit_log al LEFT JOIN agents a ON al.actor_id = a.id ${where}`,
    )
    .get(...params) as { count: number };
  const events = rows.map((event) => ({
    ...event,
    detail:
      event.detail && typeof event.detail === "string"
        ? (() => {
            try {
              return JSON.parse(event.detail as string) as unknown;
            } catch {
              return event.detail;
            }
          })()
        : (event.detail ?? null),
  }));
  return {
    events,
    pagination: {
      page: pagination.page,
      limit: pagination.limit,
      total: count.count,
      has_more: offset + pagination.limit < count.count,
    },
  };
}

async function case1Fixture(): Promise<Fixture> {
  const fx = await makeFixture("fleet");
  insertEvent(fx, 10, AGENT_A, {
    eventType: "e1",
    createdAt: "2026-01-01T00:00:01Z",
  });
  insertEvent(fx, 11, AGENT_A, {
    eventType: "e2",
    createdAt: "2026-01-01T00:00:03Z",
    detail: '{"x":1}',
  });
  insertEvent(fx, 12, AGENT_B, {
    eventType: "e3",
    createdAt: "2026-01-01T00:00:04Z",
  });
  insertEvent(fx, 13, AGENT_A, {
    eventType: "e1",
    createdAt: "2026-01-01T00:00:02Z",
    detail: "not json",
  });
  return fx;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET /v1/feed cursor (NOR-641)", () => {
  it("T1-01: legacy response golden test", async () => {
    const fx = await case1Fixture();
    const r = await get(fx, "/v1/feed?limit=2");
    expect(r.status).toBe(200);
    expect(ids(r)).toEqual([11, 13]);
    expect(r.body.data?.pagination).toEqual({
      page: 1,
      limit: 2,
      total: 3,
      has_more: true,
    });
    expect(r.body.data?.cursor).toBeUndefined();
    expect(r.body.data?.events[0]).toEqual({
      id: 11,
      event_type: "e2",
      actor_id: AGENT_A,
      target_type: "request",
      target_id: "target-11",
      detail: { x: 1 },
      created_at: "2026-01-01T00:00:03Z",
      actor_name: "name-" + AGENT_A,
    });
    expect(Object.keys(r.body.data?.events[1] ?? {})).toEqual([
      "id",
      "event_type",
      "actor_id",
      "target_type",
      "target_id",
      "detail",
      "created_at",
      "actor_name",
    ]);
    expect(r.body.data?.events[1].detail).toBe("not json");
  });

  it("T1-02: every legacy filter remains unchanged", async () => {
    const fx = await case1Fixture();
    const queries = [
      `agent_id=${AGENT_A}`,
      "event_type=e1",
      "since=2026-01-01T00:00:02Z",
      "page=2&limit=1",
      "sort=anything",
      "after=10",
      "since_id=10",
      "from_event=10",
    ];
    const plain = await get(fx, "/v1/feed");
    expect(plain.body.data).toEqual(legacyOracle(fx, ""));
    for (const q of queries) {
      const r = await get(fx, `/v1/feed?${q}`);
      expect(r.status, q).toBe(200);
      expect(r.body.data, q).toEqual(legacyOracle(fx, q));
      expect(r.body.data?.pagination, q).toBeDefined();
      expect(r.body.data?.cursor, q).toBeUndefined();
      if (
        q.startsWith("after=") ||
        q.startsWith("since_id=") ||
        q.startsWith("from_event=")
      ) {
        expect(r.body.data, q).toEqual(plain.body.data);
      }
    }
  });

  describe("T1-03: legacy listener and CLI shapes are genuinely executed", () => {
    async function fixture51(): Promise<Fixture> {
      const fx = await makeFixture("fleet");
      for (let i = 1; i <= 51; i++)
        insertEvent(fx, i, AGENT_A, { detail: `{"n":${i}}` });
      return fx;
    }

    it("T1-03: the fleet listener request GET /v1/feed?limit=50 parses unchanged", async () => {
      const fx = await fixture51();
      const r = await get(fx, "/v1/feed?limit=50");
      expect(r.status).toBe(200);
      // The listener's reading: data.events[].id and data.pagination.
      const parsed = JSON.parse(r.text) as {
        data: {
          events: Array<{ id: unknown }>;
          pagination: { has_more: unknown };
        };
      };
      const eventIds = parsed.data.events.map((e) => e.id);
      expect(eventIds).toHaveLength(50);
      expect(eventIds.every((id) => typeof id === "number")).toBe(true);
      expect(parsed.data.pagination.has_more).toBe(true);
    });

    it("T1-03: scripts/MyceliaClient.ts feed --limit 50 runs against the changed route", async () => {
      const fx = await fixture51();
      const dir = mkdtempSync(join(tmpdir(), "nor641-client-"));
      try {
        const configPath = join(dir, "agent-config.json");
        writeFileSync(
          configPath,
          JSON.stringify({
            agent_id: AGENT_A,
            agent_name: "name-" + AGENT_A,
            api_key: KEY_A,
            base_url: "https://mycelia.test",
          }),
        );
        vi.stubEnv("MYCELIA_CONFIG", configPath);
        const requested: string[] = [];
        vi.stubGlobal(
          "fetch",
          async (input: string | URL | Request, init?: RequestInit) => {
            const req = new Request(input, init);
            requested.push(req.url);
            return app.fetch(req, toEnv(fx));
          },
        );
        const lines: string[] = [];
        vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
          lines.push(args.map(String).join(" "));
        });
        const errors: string[] = [];
        vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
          errors.push(args.map(String).join(" "));
        });
        const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
          throw new Error(`process.exit(${String(code)})`);
        });
        const argv = process.argv;
        process.argv = [argv[0], "MyceliaClient.ts", "feed", "--limit", "50"];
        try {
          vi.resetModules();
          await import("../../scripts/MyceliaClient");
          await vi.waitFor(() => {
            expect(lines.filter((l) => l.includes(" by ")).length).toBe(50);
          });
        } finally {
          process.argv = argv;
          vi.unstubAllEnvs();
        }
        expect(requested).toEqual(["https://mycelia.test/v1/feed?limit=50"]);
        expect(exit).not.toHaveBeenCalled();
        expect(errors).toEqual([]);
        expect(lines.some((l) => l.includes("Network Feed"))).toBe(true);
        expect(lines.some((l) => l.includes("n=51"))).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("T1-04: start ordering and nonconsecutive ids", async () => {
    const fx = await makeFixture("fleet");
    for (const id of [2, 7, 9, 15]) insertEvent(fx, id, AGENT_A);
    const r = await get(fx, "/v1/feed?after_id=2&limit=2");
    expect(r.status).toBe(200);
    expect(ids(r)).toEqual([7, 9]);
    expect(cursorOf(r)).toEqual({
      after_id: 2,
      through_id: 15,
      last_id: 9,
      done: false,
      gap: false,
    });
    expect(r.body.data?.pagination).toBeUndefined();
  });

  it("T1-05: completion boundaries: zero, exactly limit, and limit plus one", async () => {
    const zero = await makeFixture("fleet");
    const r0 = await get(zero, "/v1/feed?after_id=5&limit=2");
    expect(ids(r0)).toEqual([]);
    expect(cursorOf(r0)).toEqual({
      after_id: 5,
      through_id: 5,
      last_id: 5,
      done: true,
      gap: false,
    });

    const exact = await makeFixture("fleet");
    for (const id of [6, 7]) insertEvent(exact, id, AGENT_A);
    const r1 = await get(exact, "/v1/feed?after_id=5&limit=2");
    expect(ids(r1)).toEqual([6, 7]);
    expect(cursorOf(r1)).toEqual({
      after_id: 5,
      through_id: 7,
      last_id: 7,
      done: true,
      gap: false,
    });

    const over = await makeFixture("fleet");
    for (const id of [6, 7, 8]) insertEvent(over, id, AGENT_A);
    const r2 = await get(over, "/v1/feed?after_id=5&limit=2");
    expect(ids(r2)).toEqual([6, 7]);
    expect(cursorOf(r2)).toEqual({
      after_id: 5,
      through_id: 8,
      last_id: 7,
      done: false,
      gap: false,
    });
  });

  it("T1-06: continuation uses the supplied bound without trusting it", async () => {
    const fx = await makeFixture("fleet");
    for (const id of [2, 4, 6, 8, 10]) insertEvent(fx, id, AGENT_A);
    insertEvent(fx, 9, AGENT_B);
    const r = await get(fx, "/v1/feed?after_id=4&through_id=8&limit=20");
    expect(ids(r)).toEqual([6, 8]);
    expect(cursorOf(r)).toEqual({
      after_id: 4,
      through_id: 8,
      last_id: 8,
      done: true,
      gap: false,
    });
    const wide = await get(
      fx,
      `/v1/feed?after_id=4&through_id=${MAX_ID}&limit=20`,
    );
    expect(ids(wide)).toEqual([6, 8, 10]);
    expect(cursorOf(wide).through_id).toBe(MAX_ID);
  });

  it("T1-07: visible-row lookahead, not raw-row lookahead", async () => {
    const fx = await makeFixture("fleet");
    insertEvent(fx, 1, AGENT_A);
    insertEvent(fx, 2, AGENT_B);
    insertEvent(fx, 3, AGENT_B);
    insertEvent(fx, 4, AGENT_A);
    const r = await get(fx, "/v1/feed?after_id=0&limit=1");
    expect(ids(r)).toEqual([1]);
    expect(cursorOf(r)).toMatchObject({
      through_id: 4,
      last_id: 1,
      done: false,
    });
    const next = await get(fx, "/v1/feed?after_id=1&through_id=4&limit=1");
    expect(ids(next)).toEqual([4]);
    expect(cursorOf(next).done).toBe(true);
  });

  it("T1-08: continuous writer cannot move the endpoint", async () => {
    const fx = await makeFixture("fleet");
    for (let i = 1; i <= 5; i++) insertEvent(fx, i, AGENT_A);
    const a = await get(fx, "/v1/feed?after_id=0&limit=2");
    expect(ids(a)).toEqual([1, 2]);
    expect(cursorOf(a)).toMatchObject({ through_id: 5, done: false });
    for (const id of [6, 7, 8]) insertEvent(fx, id, AGENT_A);
    const b = await get(fx, "/v1/feed?after_id=2&through_id=5&limit=2");
    expect(ids(b)).toEqual([3, 4]);
    expect(cursorOf(b)).toMatchObject({ through_id: 5, done: false });
    for (const id of [9, 10, 11]) insertEvent(fx, id, AGENT_A);
    const c = await get(fx, "/v1/feed?after_id=4&through_id=5&limit=2");
    expect(ids(c)).toEqual([5]);
    expect(cursorOf(c).done).toBe(true);
    for (const id of [12, 13, 14]) insertEvent(fx, id, AGENT_A);
    const d = await get(fx, "/v1/feed?after_id=5&limit=50");
    expect(ids(d)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14]);
  });

  it("T1-09: full consumer walk neither misses nor duplicates", async () => {
    const fx = await makeFixture("fleet");
    for (const id of [1, 3, 8, 9]) insertEvent(fx, id, AGENT_A);
    for (const id of [2, 4, 5, 6, 7]) insertEvent(fx, id, AGENT_B);
    const inserted: number[] = [];
    const writer = (): void => {
      inserted.push(insertEvent(fx, null, AGENT_A));
      insertEvent(fx, null, AGENT_B);
    };
    const first = await walk(fx, 0, 1, writer);
    expect(first.ids).toEqual([1, 3, 8, 9]);
    expect(first.certified).toBe(true);
    expect(first.stored).toBe(9);
    const insertedByFirst = [...inserted];
    const second = await walk(fx, first.stored, 50);
    expect(second.ids).toEqual(insertedByFirst);
    expect(second.stored).toBe(insertedByFirst[insertedByFirst.length - 1]);
  });

  describe("T1-10: fleet and company scoping in both cursor forms", () => {
    for (const mode of ["fleet", "company"] as const) {
      it(`T1-10: ${mode} mode`, async () => {
        const fx = await makeFixture(mode);
        insertEvent(fx, 1, AGENT_A, { detail: '{"s":"secret-a"}' });
        insertEvent(fx, 2, AGENT_B, { detail: '{"s":"secret-b"}' });
        insertEvent(fx, 3, AGENT_A, { detail: '{"s":"secret-a2"}' });
        insertEvent(fx, 4, AGENT_B, { detail: '{"s":"secret-b2"}' });
        const start = await get(fx, "/v1/feed?after_id=0&limit=50");
        expect(start.status).toBe(200);
        expect(ids(start)).toEqual([1, 3]);
        expect(cursorOf(start).through_id).toBe(3);
        const cont = await get(
          fx,
          `/v1/feed?after_id=0&through_id=${MAX_ID}&limit=50`,
        );
        expect(ids(cont)).toEqual([1, 3]);
        expect(cursorOf(cont).through_id).toBe(MAX_ID);
        for (const r of [start, cont]) {
          expect(r.text).not.toContain("secret-b");
          expect(r.text).not.toContain(AGENT_B);
          expect(r.text).not.toContain("target-2");
          expect(r.text).not.toContain("target-4");
        }
      });
    }
  });

  it("T1-11: community behaviour remains global", async () => {
    const fx = await makeFixture("community");
    insertEvent(fx, 1, AGENT_A);
    insertEvent(fx, 2, AGENT_B);
    insertEvent(fx, 3, AGENT_A);
    insertEvent(fx, 4, AGENT_B);
    const r = await get(fx, "/v1/feed?after_id=0&limit=50");
    expect(ids(r)).toEqual([1, 2, 3, 4]);
    expect(cursorOf(r).through_id).toBe(4);
  });

  it("T1-12: null or missing actor preserves current scoped semantics", async () => {
    for (const mode of ["fleet", "community"] as const) {
      const fx = await makeFixture(mode);
      insertEvent(fx, 1, AGENT_A);
      insertEvent(fx, 2, null);
      // audit_log.actor_id carries no foreign key, so no pragma is needed.
      insertEvent(fx, 3, "agent-that-does-not-exist");
      const r = await get(fx, "/v1/feed?after_id=0");
      if (mode === "fleet") {
        expect(ids(r)).toEqual([1]);
      } else {
        expect(ids(r)).toEqual([1, 2, 3]);
        const legacy = await get(fx, "/v1/feed");
        const byId = new Map(
          (legacy.body.data?.events ?? []).map((e) => [e.id, e.actor_name]),
        );
        for (const e of r.body.data?.events ?? [])
          expect(e.actor_name).toEqual(byId.get(e.id));
        expect(r.body.data?.events[1].actor_name).toBeNull();
        expect(r.body.data?.events[2].actor_name).toBeNull();
      }
    }
  });

  it("T1-13: other-owner event existence does not alter scoped metadata", async () => {
    const x = await makeFixture("fleet");
    const y = await makeFixture("fleet");
    setBoundary(x, 100);
    setBoundary(y, 100);
    const insertMany = y.env.DB.db.transaction(() => {
      for (let id = 101; id <= 1000; id++) insertEvent(y, id, AGENT_B);
    });
    insertMany();
    const rx = await get(x, "/v1/feed?after_id=100&limit=20");
    const ry = await get(y, "/v1/feed?after_id=100&limit=20");
    expect(rx.status).toBe(ry.status);
    expect(withoutMeta(rx.body)).toEqual(withoutMeta(ry.body));
    expect(rx.headers).toEqual(ry.headers);
    expect(ids(rx)).toEqual([]);
    expect(cursorOf(rx)).toEqual({
      after_id: 100,
      through_id: 100,
      last_id: 100,
      done: true,
      gap: false,
    });
  });

  it("T1-14: every forbidden parameter is rejected by presence, including empty values", async () => {
    const fx = await makeFixture("fleet");
    for (const extra of [
      `agent_id=${AGENT_A}`,
      "event_type=e1",
      "since=2026-01-01",
      "page=1",
      "sort=id",
      "agent_id=",
      "page=",
    ]) {
      const r = await get(fx, `/v1/feed?after_id=0&${extra}`);
      expect(r.status, extra).toBe(400);
      expect(r.body.ok).toBe(false);
      expect(r.body.error?.message).toContain(extra.split("=")[0]);
      expect(r.body.error?.message).toContain("whole visible stream");
      expect(r.body.error?.message).toContain("takes no filters");
      expect(r.body.data).toBeUndefined();
    }
  });

  it("T1-15: cursor numeric grammar is exact", async () => {
    const fx = await makeFixture("fleet");
    const bad = [
      "",
      "-1",
      "1.0",
      "1e3",
      "+1",
      "%201",
      "1%20",
      "%09",
      "%EF%BC%91%EF%BC%92",
      "0x10",
      "NaN",
      "Infinity",
      "9007199254740992",
    ];
    for (const value of bad) {
      const a = await get(fx, `/v1/feed?after_id=${value}`);
      expect(a.status, `after_id=${value}`).toBe(400);
      expect(a.body.ok).toBe(false);
      expect(a.body.error?.message).toContain("after_id");
      const t = await get(fx, `/v1/feed?after_id=0&through_id=${value}`);
      expect(t.status, `through_id=${value}`).toBe(400);
      expect(t.body.error?.message).toContain("through_id");
    }
    const padded = await get(fx, "/v1/feed?after_id=0001");
    expect(padded.status).toBe(200);
    expect(cursorOf(padded).after_id).toBe(1);
    const top = await get(fx, `/v1/feed?after_id=${MAX_ID}`);
    expect(top.status).toBe(200);
    expect(cursorOf(top).after_id).toBe(MAX_ID);
    expect(top.text).toContain(`"after_id":${MAX_ID}`);
  });

  it("T1-16: decoded duplicate parameters are rejected", async () => {
    const fx = await makeFixture("fleet");
    for (const [query, name] of [
      ["after_id=1&after_id=2", "after_id"],
      ["after_id=1&%61fter_id=2", "after_id"],
      ["after_id=1&through_id=3&through_id=4", "through_id"],
      ["after_id=1&through_id=3&%74hrough_id=4", "through_id"],
    ]) {
      const r = await get(fx, `/v1/feed?${query}`);
      expect(r.status, query).toBe(400);
      expect(r.body.error?.message).toContain(name);
    }
  });

  it("T1-17: relational validation", async () => {
    const fx = await makeFixture("fleet");
    const alone = await get(fx, "/v1/feed?through_id=10");
    expect(alone.status).toBe(400);
    expect(alone.body.error?.message).toContain("after_id");
    const below = await get(fx, "/v1/feed?after_id=10&through_id=9");
    expect(below.status).toBe(400);
    const equal = await get(fx, "/v1/feed?after_id=10&through_id=10");
    expect(equal.status).toBe(200);
    expect(ids(equal)).toEqual([]);
    expect(cursorOf(equal)).toMatchObject({ last_id: 10, done: true });
  });

  it("T1-18: gap boundary truth table without leaking the boundary field", async () => {
    const fx = await makeFixture("fleet");
    setBoundary(fx, 50);
    const setAt = "2001-02-03T04:05:06.789Z";
    fx.env.DB.db
      .prepare("UPDATE feed_history SET set_at = ? WHERE id = 1")
      .run(setAt);
    insertEvent(fx, 51, AGENT_A);
    insertEvent(fx, 52, AGENT_A);
    const below = await get(fx, "/v1/feed?after_id=49");
    const at = await get(fx, "/v1/feed?after_id=50");
    const above = await get(fx, "/v1/feed?after_id=51&through_id=52");
    expect([below.status, at.status, above.status]).toEqual([200, 200, 200]);
    expect(cursorOf(below).gap).toBe(true);
    expect(cursorOf(at).gap).toBe(false);
    expect(cursorOf(above).gap).toBe(false);
    for (const r of [below, at, above]) {
      const all = r.text + JSON.stringify(r.headers);
      expect(all).not.toContain("complete_from_id");
      expect(all).not.toContain(setAt);
      expect(all).not.toContain("boundary");
      expect(Object.keys(cursorOf(r)).sort()).toEqual(
        ["after_id", "done", "gap", "last_id", "through_id"].sort(),
      );
    }
  });

  it("T1-19: gap is ORed across a walk", async () => {
    const fx = await makeFixture("fleet");
    for (const id of [1, 2, 3]) insertEvent(fx, id, AGENT_A);
    const replies: Cursor[] = [];
    let pruned = false;
    const prune = fx.env.DB.db.transaction(() => {
      fx.env.DB.db.prepare("DELETE FROM audit_log WHERE id = 2").run();
      setBoundary(fx, 2);
    });
    // The documented consumer, with the prune between its first and second call.
    const result = await walk(fx, 0, 1, () => {
      const last = seen[seen.length - 1];
      replies.push(cursorOf(last));
      if (!pruned) {
        prune();
        pruned = true;
      }
    });
    expect(replies[0]).toMatchObject({ through_id: 3, gap: false, last_id: 1 });
    expect(replies[1]).toMatchObject({ gap: true, done: true, last_id: 3 });
    expect(result.ids).toEqual([1, 3]);
    expect(result.certified).toBe(false);
    expect(result.stored).toBe(0);
  });

  it("T1-20: one feed-read statement per start and continuation", async () => {
    const fx = await makeFixture("fleet");
    for (const id of [1, 2, 3]) insertEvent(fx, id, AGENT_A);
    for (const path of [
      "/v1/feed?after_id=0&limit=1",
      "/v1/feed?after_id=1&through_id=3&limit=1",
    ]) {
      fx.env.DB.resetCounters();
      const r = await get(fx, path);
      expect(r.status).toBe(200);
      const reads = feedReads(fx);
      expect(reads, path).toHaveLength(1);
      expect(reads[0]).toContain("feed_history");
      expect(reads[0]).toContain("audit_log");
      expect(reads[0]).toContain("LIMIT ?");
    }
  });

  it("T1-21: interstatement insert trap", async () => {
    const fx = await makeFixture("fleet");
    insertEvent(fx, 1, AGENT_A);
    let reads = 0;
    let fired = false;
    fx.env.DB.beforeExecute = (sql) => {
      if (!isFeedRead(sql)) return;
      if (reads >= 1) {
        insertEvent(fx, 2, AGENT_A);
        fired = true;
      }
      reads++;
    };
    const r = await get(fx, "/v1/feed?after_id=0&limit=1");
    fx.env.DB.beforeExecute = null;
    expect(fired).toBe(false);
    expect(reads).toBe(1);
    expect(ids(r)).toEqual([1]);
    expect(cursorOf(r)).toMatchObject({ through_id: 1, done: true });
  });

  it("T1-22: interstatement prune trap", async () => {
    const fx = await makeFixture("fleet");
    insertEvent(fx, 1, AGENT_A);
    insertEvent(fx, 2, AGENT_A);
    const prune = fx.env.DB.db.transaction(() => {
      fx.env.DB.db.prepare("DELETE FROM audit_log WHERE id = 2").run();
      setBoundary(fx, 2);
    });
    let reads = 0;
    let fired = false;
    fx.env.DB.beforeExecute = (sql) => {
      if (!isFeedRead(sql)) return;
      if (reads >= 1 && !fired) {
        prune();
        fired = true;
      }
      reads++;
    };
    const r = await get(fx, "/v1/feed?after_id=0&limit=1");
    fx.env.DB.beforeExecute = null;
    expect(fired).toBe(false);
    expect(ids(r)).toEqual([1]);
    expect(cursorOf(r)).toEqual({
      after_id: 0,
      through_id: 2,
      last_id: 1,
      done: false,
      gap: false,
    });
    // The prune lands after the request, as a separate transaction; the next
    // request reports it.
    prune();
    const next = await get(fx, "/v1/feed?after_id=1&through_id=2&limit=1");
    expect(ids(next)).toEqual([]);
    expect(cursorOf(next)).toMatchObject({ gap: true, done: true });
  });

  describe("T1-23: missing boundary fails closed only on cursor requests", () => {
    for (const how of ["row deleted", "table dropped"] as const) {
      it(`T1-23: ${how}`, async () => {
        const fx = await makeFixture("fleet");
        insertEvent(fx, 1, AGENT_A);
        fx.env.DB.db.exec(
          how === "row deleted"
            ? "DELETE FROM feed_history"
            : "DROP TABLE feed_history",
        );
        for (const path of [
          "/v1/feed?after_id=0",
          "/v1/feed?after_id=0&through_id=5",
        ]) {
          const r = await get(fx, path);
          expect(r.status).toBe(503);
          expect(r.body.ok).toBe(false);
          expect(r.body.error?.message).toContain("completeness boundary");
          expect(r.body.data).toBeUndefined();
          expect(r.text).not.toContain('"gap"');
        }
        const list = await get(fx, "/v1/feed?limit=20");
        expect(list.status).toBe(200);
        expect(ids(list)).toEqual([1]);
        expect(list.body.data?.pagination).toBeDefined();
      });
    }
  });

  // Codex audit a3 on PR 13, finding 1: an id beyond the exact JavaScript
  // integer range must fail closed, never be rounded into the response.
  it("an event id beyond the exact integer range fails closed", async () => {
    const fx = await makeFixture("fleet");
    insertEvent(fx, 1, AGENT_A);
    insertEvent(fx, MAX_ID + 2, AGENT_A, {
      createdAt: "2026-01-01T00:00:02.000Z",
    });
    for (const path of ["/v1/feed?after_id=0", "/v1/feed?after_id=1"]) {
      const r = await get(fx, path);
      expect(r.status).toBe(503);
      expect(r.body.ok).toBe(false);
      expect(r.body.error?.message).toContain("largest id the cursor");
      expect(r.body.data).toBeUndefined();
    }
    const list = await get(fx, "/v1/feed?limit=20");
    expect(list.status).toBe(200);
  });

  describe("T1-24: migration initialization and constraints", () => {
    it("T1-24: empty audit_log gives boundary 0", () => {
      const env = createTestEnv();
      applyMigrationsSync(env);
      const rows = env.DB.db
        .prepare("SELECT * FROM feed_history")
        .all() as Array<{
        id: number;
        complete_from_id: number;
        set_at: string;
      }>;
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(1);
      expect(rows[0].complete_from_id).toBe(0);
      expect(rows[0].set_at.length).toBeGreaterThan(0);
    });

    it("T1-24: populated audit_log gives the greatest id", async () => {
      const fx = await makeFixture("fleet");
      fx.env.DB.db.exec("DROP TABLE feed_history");
      for (const id of [2, 9, 40]) insertEvent(fx, id, AGENT_A);
      fx.env.DB.db.prepare("DELETE FROM audit_log WHERE id = 9").run();
      fx.env.DB.db.exec(migration0018);
      const row = fx.env.DB.db
        .prepare("SELECT complete_from_id FROM feed_history")
        .get() as {
        complete_from_id: number;
      };
      expect(row.complete_from_id).toBe(40);
    });

    it("T1-24: the table's constraints hold", () => {
      const env = createTestEnv();
      applyMigrationsSync(env);
      const db = env.DB.db;
      expect(() =>
        db
          .prepare(
            "INSERT INTO feed_history (id, complete_from_id, set_at) VALUES (2, 0, 'x')",
          )
          .run(),
      ).toThrow();
      expect(() =>
        db.prepare("UPDATE feed_history SET complete_from_id = NULL").run(),
      ).toThrow();
      expect(() =>
        db.prepare("UPDATE feed_history SET set_at = NULL").run(),
      ).toThrow();
      expect(() =>
        db
          .prepare(
            "INSERT INTO feed_history (id, complete_from_id, set_at) VALUES (1, 0, 'x')",
          )
          .run(),
      ).toThrow();
    });
  });

  it("T1-25: migration re-execution cannot move the boundary", async () => {
    const fx = await makeFixture("fleet");
    fx.env.DB.db.exec("DROP TABLE feed_history");
    insertEvent(fx, 40, AGENT_A);
    fx.env.DB.db.exec(migration0018);
    const before = fx.env.DB.db.prepare("SELECT * FROM feed_history").all();
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ complete_from_id: 40 });
    insertEvent(fx, 100, AGENT_A);
    expect(() => fx.env.DB.db.exec(migration0018)).not.toThrow();
    const after = fx.env.DB.db.prepare("SELECT * FROM feed_history").all();
    expect(after).toEqual(before);
  });

  it("T1-26: the integration harness actually applies the migration", async () => {
    const env = createTestEnv();
    applyMigrationsSync(env);
    const table = env.DB.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'feed_history'",
      )
      .get();
    expect(table).toEqual({ name: "feed_history" });
    expect(
      env.DB.db.prepare("SELECT COUNT(*) AS n FROM feed_history").get(),
    ).toEqual({ n: 1 });
    await insertAgent(env, AGENT_A, "owner-a", KEY_A);
    const r = await get({ env, mode: "fleet" }, "/v1/feed?after_id=0");
    expect(r.status).toBe(200);
  });

  describe("T1-27: authentication parity", () => {
    for (const mode of ["fleet", "company", "community"] as const) {
      it(`T1-27: ${mode} mode`, async () => {
        const fx = await makeFixture(mode);
        insertEvent(fx, 1, AGENT_A);
        await insertAgent(fx.env, "agent-obs-0000", "owner-a", KEY_OBS);
        await insertAgent(
          fx.env,
          "agent-sus-0000",
          "owner-a",
          KEY_SUSPENDED,
          "suspended",
        );
        for (const path of ["/v1/feed", "/v1/feed?after_id=0"]) {
          const none = await get(fx, path, null);
          expect(none.status, path).toBe(401);
          expect(none.body.error?.code).toBe("UNAUTHORIZED");
          const invalid = await get(fx, path, "mycelia_live_" + "e".repeat(64));
          expect(invalid.status, path).toBe(401);
          const suspended = await get(fx, path, KEY_SUSPENDED);
          expect(suspended.status, path).toBe(403);
        }
        const obsList = await get(fx, "/v1/feed", KEY_OBS);
        const obsCursor = await get(fx, "/v1/feed?after_id=0", KEY_OBS);
        expect(obsCursor.status).toBe(obsList.status);
        expect(obsList.status).toBe(200);
        expect(ids(obsCursor)).toEqual(ids(obsList));
      });
    }
  });

  it("T1-28: rate-limit parity", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-01T00:00:10Z"));
    const fx = await makeFixture("fleet");
    insertEvent(fx, 1, AGENT_A);
    insertEvent(fx, 2, AGENT_B);
    for (const [path, key] of [
      ["/v1/feed?after_id=0", KEY_A],
      ["/v1/feed", KEY_B],
    ] as const) {
      for (let i = 0; i < 60; i++) {
        const r = await get(fx, path, key);
        expect(r.status, `${path} #${i + 1}`).toBe(200);
      }
      const limited = await get(fx, path, key);
      expect(limited.status).toBe(429);
      expect(limited.body.error?.code).toBe("RATE_LIMITED");
      expect(limited.headers["x-ratelimit-limit"]).toBe("60");
      expect(limited.headers["x-ratelimit-remaining"]).toBe("0");
      expect(limited.headers["x-ratelimit-reset"]).toBeDefined();
    }
  });

  it("T1-29: no unintended writes from cursor handling", async () => {
    const fx = await makeFixture("fleet");
    for (const id of [1, 2, 3]) insertEvent(fx, id, AGENT_A);
    const snapshot = (): unknown => ({
      audit: fx.env.DB.db.prepare("SELECT * FROM audit_log ORDER BY id").all(),
      history: fx.env.DB.db.prepare("SELECT * FROM feed_history").all(),
      seq: fx.env.DB.db
        .prepare("SELECT * FROM sqlite_sequence WHERE name = 'audit_log'")
        .all(),
    });
    const before = snapshot();
    fx.env.DB.resetCounters();
    expect((await get(fx, "/v1/feed?after_id=0")).status).toBe(200);
    expect((await get(fx, "/v1/feed?after_id=0&through_id=3")).status).toBe(
      200,
    );
    expect(snapshot()).toEqual(before);
    const feedWrites = fx.env.DB.executed.filter(
      (sql) =>
        !isFeedRead(sql) &&
        (sql.includes("audit_log") || sql.includes("feed_history")),
    );
    expect(feedWrites).toEqual([]);
  });

  it("T1-30: test discovery cannot silently omit the suite", () => {
    expect(
      new URL(import.meta.url).pathname.endsWith(
        "tests/integration/feed-cursor.test.ts",
      ),
    ).toBe(true);
    expect(vitestConfig.test?.include).toContain("tests/**/*.test.ts");
  });
});

describe("proposal tests not covered by the T1 cases (NOR-641)", () => {
  it("P-01: a consumer walking under a continuous writer reads every visible row exactly once", async () => {
    const fx = await makeFixture("fleet");
    for (let i = 0; i < 7; i++)
      insertEvent(fx, null, i % 3 === 0 ? AGENT_B : AGENT_A);
    let writes = 0;
    const writer = (): void => {
      if (writes >= 12) return;
      writes++;
      // More visible rows per call than the walk's limit, plus a hidden one.
      insertEvent(fx, null, AGENT_A);
      insertEvent(fx, null, AGENT_A);
      insertEvent(fx, null, AGENT_A);
      insertEvent(fx, null, AGENT_B);
    };
    const read: number[] = [];
    let stored = 0;
    for (let w = 0; w < 50; w++) {
      const result = await walk(fx, stored, 2, writer);
      expect(result.certified).toBe(true);
      read.push(...result.ids);
      stored = result.stored;
      if (result.ids.length === 0 && writes >= 12) break;
    }
    const visible = (
      fx.env.DB.db
        .prepare("SELECT id FROM audit_log WHERE actor_id = ? ORDER BY id")
        .all(AGENT_A) as Array<{
        id: number;
      }>
    ).map((r) => r.id);
    expect(read).toEqual(visible);
    expect(new Set(read).size).toBe(read.length);
  });

  it("P-02: a clean position reports gap once the boundary is advanced past it (pruning contract)", async () => {
    const fx = await makeFixture("fleet");
    for (const id of [1, 2, 3]) insertEvent(fx, id, AGENT_A);
    expect(cursorOf(await get(fx, "/v1/feed?after_id=1")).gap).toBe(false);
    setBoundary(fx, 2);
    expect(cursorOf(await get(fx, "/v1/feed?after_id=1")).gap).toBe(true);
    expect(cursorOf(await get(fx, "/v1/feed?after_id=2")).gap).toBe(false);
  });

  it("P-03: a non-numeric limit falls back to the default of 20, and limit is clamped to 50", async () => {
    const fx = await makeFixture("community");
    for (let i = 1; i <= 60; i++) insertEvent(fx, i, AGENT_A);
    expect(ids(await get(fx, "/v1/feed?after_id=0&limit=abc"))).toHaveLength(
      20,
    );
    expect(ids(await get(fx, "/v1/feed?after_id=0"))).toHaveLength(20);
    expect(ids(await get(fx, "/v1/feed?after_id=0&limit=500"))).toHaveLength(
      50,
    );
    expect(ids(await get(fx, "/v1/feed?after_id=0&limit=0"))).toHaveLength(1);
  });

  it("P-04: complete_from_id appears in no response body or header produced by this file", () => {
    expect(seen.length).toBeGreaterThan(100);
    for (const r of seen) {
      expect(r.text).not.toContain("complete_from_id");
      expect(JSON.stringify(r.headers)).not.toContain("complete_from_id");
    }
  });
});

describe("src/lib/feed-cursor.ts units (NOR-641)", () => {
  it("parseCursorRequest returns the parsed request", () => {
    expect(
      parseCursorRequest(
        new URLSearchParams("after_id=3&through_id=9&limit=5"),
      ),
    ).toEqual({
      ok: true,
      request: { afterId: 3, throughId: 9, limit: 5 },
    });
  });

  it("buildCursorStatement binds the scoped start and the unscoped continuation in order", () => {
    expect(
      buildCursorStatement({ afterId: 4, throughId: null, limit: 2 }, "owner-a")
        .params,
    ).toEqual([4, "owner-a", 4, 3]);
    expect(
      buildCursorStatement({ afterId: 4, throughId: 8, limit: 2 }, null).params,
    ).toEqual([4, 8, 8, 3]);
  });

  it("decodeDetail matches the list path", () => {
    expect(decodeDetail('{"a":1}')).toEqual({ a: 1 });
    expect(decodeDetail("plain")).toBe("plain");
    expect(decodeDetail(null)).toBeNull();
    expect(decodeDetail(undefined)).toBeNull();
    expect(decodeDetail("")).toBe("");
    expect(decodeDetail(7)).toBe(7);
  });

  it("readFeedCursor rethrows a database error that is not the missing boundary", async () => {
    const failing = {
      prepare: () => ({
        bind: () => ({
          all: async () => {
            throw new Error("D1_ERROR: disk I/O error");
          },
        }),
      }),
    };
    await expect(
      // A stub with only the prepare/bind/all chain the function calls; the
      // full D1Database type has no simpler structural subset to name.
      readFeedCursor(
        failing as unknown as D1Database,
        new URLSearchParams("after_id=0"),
        null,
      ),
    ).rejects.toThrow("disk I/O error");
  });
});
