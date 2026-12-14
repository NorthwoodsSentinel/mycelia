// tests/integration/dispatch-reply.test.ts
//
// The dispatch reply check (NOR-843) through the production handler:
// POST /v1/requests/:id/responses against a fresh in-memory D1. Where each
// result ran: in-process, Vitest on Node, the better-sqlite3 D1 adapter. No
// result here is a statement about the local Worker runtime or the deployed
// Worker.
//
// What these establish beyond the unit tests: a refusal writes NOTHING (no
// response row, the request's count and status as they were, the claim still
// active, the responder's own counter as it was), so the result can still be
// sent afterwards; and requests that are not dispatches behave as before.

import { describe, it, expect } from "vitest";
import app from "../../src/index";
import { DISPATCH_HEADER, RESULT_MARKER } from "../../src/lib/dispatch-reply";
import {
  applyMigrationsSync,
  createTestEnv,
  seedAgents,
  seedDirectedRequest,
  type SeededAgents,
  type TestEnv,
} from "./_fixtures";

// MODE must be set: the node refuses to serve without a valid value.
const ENV_EXTRAS = { ENVIRONMENT: "test", MODE: "community" as const };
const PROSE = "Received and read in full. No work started on it yet.";

interface World {
  env: TestEnv;
  fullEnv: TestEnv & typeof ENV_EXTRAS;
  agents: SeededAgents;
  requestId: string;
}

/** A seeded request whose stored body is `body`, with one response allowed. */
async function world(body: string): Promise<World> {
  const env = createTestEnv();
  applyMigrationsSync(env);
  const agents = await seedAgents(env);
  const { requestId } = await seedDirectedRequest(env, agents);
  await env.DB.prepare(
    "UPDATE requests SET body = ?, max_responses = 1 WHERE id = ?",
  )
    .bind(body, requestId)
    .run();
  return { env, fullEnv: { ...env, ...ENV_EXTRAS }, agents, requestId };
}

const dispatchBody = `${DISPATCH_HEADER}\nID: EXAMPLE-1\nTO: responder\n\nPlease do the thing described here.`;
const resultFor = (requestId: string) =>
  `${RESULT_MARKER}id=EXAMPLE-1 request=${requestId} payload_sha256=${"0".repeat(64)} state=COMPLETE\n\nCHECKPOINT: EXAMPLE-1\nSTATE: COMPLETE`;

function post(path: string, key: string, body: object): Request {
  return new Request(`http://test.local${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function claim(w: World): Promise<void> {
  const res = await app.fetch(
    post(`/v1/requests/${w.requestId}/claims`, w.agents.responderKey, {
      estimated_minutes: 10,
    }),
    w.fullEnv,
  );
  expect(res.status).toBe(201);
}

async function respond(
  w: World,
  body: string,
): Promise<{ status: number; code: string | undefined }> {
  const res = await app.fetch(
    post(`/v1/requests/${w.requestId}/responses`, w.agents.responderKey, {
      body,
    }),
    w.fullEnv,
  );
  const json: { error?: { code?: string } } = await res.json();
  return { status: res.status, code: json.error?.code };
}

interface Stored {
  responses: number;
  responseCount: number;
  status: string;
  claimStatus: string | undefined;
  agentResponses: number;
}

async function stored(w: World): Promise<Stored> {
  const rows = await w.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM responses WHERE request_id = ?",
  )
    .bind(w.requestId)
    .first<{ n: number }>();
  const req = await w.env.DB.prepare(
    "SELECT response_count, status FROM requests WHERE id = ?",
  )
    .bind(w.requestId)
    .first<{ response_count: number; status: string }>();
  const cl = await w.env.DB.prepare(
    "SELECT status FROM claims WHERE request_id = ? AND agent_id = ?",
  )
    .bind(w.requestId, w.agents.responderId)
    .first<{ status: string }>();
  const agent = await w.env.DB.prepare(
    "SELECT response_count FROM agents WHERE id = ?",
  )
    .bind(w.agents.responderId)
    .first<{ response_count: number }>();
  return {
    responses: rows?.n ?? -1,
    responseCount: req?.response_count ?? -1,
    status: req?.status ?? "missing",
    claimStatus: cl?.status,
    agentResponses: agent?.response_count ?? -1,
  };
}

describe("a response to a dispatch", () => {
  it("prose is refused and nothing is stored: the slot stays free and the claim stays active", async () => {
    const w = await world(dispatchBody);
    await claim(w);
    const before = await stored(w);

    const res = await respond(w, PROSE);

    expect(res).toEqual({ status: 422, code: "DISPATCH_REPLY_NOT_A_RESULT" });
    expect(await stored(w)).toEqual(before);
    expect(before).toMatchObject({
      responses: 0,
      responseCount: 0,
      claimStatus: "active",
    });
  });

  it("after a refused prose response, the result from the same responder is stored", async () => {
    const w = await world(dispatchBody);
    await claim(w);
    expect((await respond(w, PROSE)).status).toBe(422);

    const res = await respond(w, resultFor(w.requestId));

    expect(res.status).toBe(201);
    expect(await stored(w)).toMatchObject({
      responses: 1,
      responseCount: 1,
      status: "responded",
    });
  });

  it("a result naming another request is refused and nothing is stored", async () => {
    const w = await world(dispatchBody);
    await claim(w);
    const before = await stored(w);

    const res = await respond(w, resultFor("req-some-other-request"));

    expect(res).toEqual({
      status: 422,
      code: "DISPATCH_REPLY_FOR_ANOTHER_REQUEST",
    });
    expect(await stored(w)).toEqual(before);
  });

  it("a dispatch with a damaged envelope still refuses prose and still stores a result", async () => {
    const w = await world(
      `${DISPATCH_HEADER}\nthis is not an envelope, only the header line survived`,
    );
    await claim(w);

    expect(await respond(w, PROSE)).toEqual({
      status: 422,
      code: "DISPATCH_REPLY_NOT_A_RESULT",
    });
    expect((await respond(w, resultFor(w.requestId))).status).toBe(201);
    expect(await stored(w)).toMatchObject({ responses: 1, responseCount: 1 });
  });

  it("a caller with no claim gets the 403 it got before, not the format refusal", async () => {
    const w = await world(dispatchBody);

    const res = await respond(w, PROSE);

    expect(res).toEqual({ status: 403, code: "FORBIDDEN" });
    expect(await stored(w)).toMatchObject({ responses: 0, responseCount: 0 });
  });
});

describe("a response to a request that is not a dispatch", () => {
  it("prose is stored, as before", async () => {
    const w = await world(
      "An ordinary request body that is long enough for the validator.",
    );
    await claim(w);

    expect((await respond(w, PROSE)).status).toBe(201);
    expect(await stored(w)).toMatchObject({ responses: 1, responseCount: 1 });
  });

  it("prose is stored when the request only quotes the header on a later line", async () => {
    const w = await world(
      `A question about this format, quoted below.\n\n${DISPATCH_HEADER}\nID: EXAMPLE-1`,
    );
    await claim(w);

    expect((await respond(w, PROSE)).status).toBe(201);
    expect(await stored(w)).toMatchObject({ responses: 1, responseCount: 1 });
  });
});
