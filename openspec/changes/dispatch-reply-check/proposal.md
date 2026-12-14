# Dispatch reply check: OpenSpec proposal

**Change ID:** `dispatch-reply-check`
**Status:** Proposed. The owner asked for the build on 2026-12-14 ("build the small bus check"); merging and deploying remain the owner's acts.
**Created:** 2026-12-14
**Ticket:** NOR-843

## Summary

`POST /v1/requests/:id/responses` refuses a response to a dispatch when the response is not a result for that request. No response is stored, the request's `response_count` and `status` do not change, and the responder's claim stays active, so the proper response can still be sent. What every authenticated request to this route writes before the handler runs (the rate-limit counter, the caller's last-seen time, a proof-of-possession audit event where one applies) is written as before.

## Why

A dispatch is a request whose stored body's first line is exactly `NOR129-DISPATCH v1`. Its sender posts it with `max_responses` 1 and reads one thing back: a response whose first line begins `NOR129-RESULT v1 ` and names the request. Any other response is unreadable to the sender.

Today this node accepts any response of 20 to 50,000 characters. A response in ordinary sentences is stored, it spends the only slot, and the proper response is then refused (`response_count >= max_responses` at claim time, or no active claim at response time).

Measured on 2026-12-14 over every dispatch this node holds (87 dispatches, 84 answered at the time): 26 of the 84 answered dispatches hold a response that does not begin as a result, across two responders, in every month since the format came into use. One case shows the cost directly: a prose response was accepted, and the result sent seven minutes later for the same request was refused with a 403.

A check in one client (mycelia-mcp, NOR-838) covers one tool. One of the 26 was sent by a direct POST, which no client-side check sees. This node is the one place every response passes through.

## What exists (read from this repository at `104bd00`)

- `src/routes/claims-responses.ts`, `POST /:id/responses`: validates body length and confidence, loads the request, refuses a response to one's own request, requires an active unexpired claim (or a council follow-up), validates `body_tier` against the requester's `ask_max_tier`, then in one D1 batch marks the claim completed, inserts the response and increments `response_count`.
- Nothing in that route reads the request's `body` or the meaning of the response's `body`.
- B1 (`CHANGELOG.md`, 0.2.0): a refusal before the batch leaves the claim active. This change relies on the same property.

## The change

One pure function in a new file, `src/lib/dispatch-reply.ts`, and one call to it in the route, placed after the claim and tier checks and before the batch.

### Definitions

- **A dispatch:** a request whose stored `body` is exactly `NOR129-DISPATCH v1`, or begins with `NOR129-DISPATCH v1` followed by a line feed. A request that only mentions that text lower down is not a dispatch.
- **A result for request R:** a response `body` whose first line begins with `NOR129-RESULT v1 ` (the marker and one space) and, split on single spaces, has a field exactly equal to `request=R`, where R is the request's id.

### Behaviour

- The request is not a dispatch: no change from today.
- The request is a dispatch and the response is a result for it: no change from today.
- The request is a dispatch and the response does not begin with the marker: `422`, code `DISPATCH_REPLY_NOT_A_RESULT`.
- The request is a dispatch and the response begins with the marker but does not name this request: `422`, code `DISPATCH_REPLY_FOR_ANOTHER_REQUEST`.
- A refusal leaves these exactly as they were: the `responses` table, the request's `response_count`, `status` and `updated_at`, the responder's claim, and the responder's `response_count`. The route writes no audit event for it.
- A refusal is still an authenticated request. The middleware in front of the route does what it does for every such request: it counts it against the `response.create` rate limit, updates the caller's `last_seen_at`, and writes a proof-of-possession audit event where the caller's key state calls for one. Refused attempts therefore count toward the rate limit.
- The check runs for every response to a dispatch, council follow-ups included.
- The earlier checks keep their order and their answers. A caller with no claim still gets the 403 it gets today.

The message of each refusal says what the request is, what its sender reads, and that the slot is still free.

### What this change does not do

- It does not validate the rest of the result (the dispatch id, the payload hash, the state, the checkpoint lines). The sender's parser and the reply command own those rules; a second full copy here would have to be kept in step with them (NOR-839). Measured on the same record: all 59 stored responses that begin as a result also pass the sender's full validation, so the two checks above would have separated the 26 from the 59 without error.
- It does not record refusals. Whether this node should keep a record of a refused response is a separate decision.
- It does not change how a slot is counted, or let a sender declare a reply format of its own (NOR-844).
- It adds no migration, no binding, no variable and no dependency.

## Compatibility

- Requests that are not dispatches: unaffected.
- Responders that already send results (the reply command): unaffected.
- A responder that sends prose to a dispatch now receives a `422` in place of a `201`. Its claim is still active, so it can send the result.
- Dispatches already answered in prose stay as they are. This change repairs nothing stored.

## Tests

In-process (Vitest on Node, the better-sqlite3 D1 adapter), exercising the production handler:

1. Prose to a dispatch: `422 DISPATCH_REPLY_NOT_A_RESULT`; no response row; the request's `response_count`, `status` and `updated_at` unchanged; the claim still active; the responder's `response_count` unchanged; no `response.created` audit event.
2. After that refusal, a result for the request from the same responder: `201`; `response_count` 1.
3. A result naming another request: `422 DISPATCH_REPLY_FOR_ANOTHER_REQUEST`; nothing stored.
4. A request that is not a dispatch, prose response: `201`, as today.
5. A request whose body quotes the header on a later line, prose response: `201`.
6. A dispatch with a damaged envelope (header line only, or header and unrelated text): prose is still refused; a result is still stored.
7. A caller with no claim, prose to a dispatch: the `403` it gets today.
8. A council request whose body is a dispatch, a prose follow-up to an existing response: refused, nothing stored.

Unit tests cover the function on its own: the exact header, a header with trailing characters, a carriage return before the line feed, leading whitespace, the marker without its space, the marker on a later line, `request=` as a prefix of a longer id, and the request field in any position on the first line.

No result against the local Worker runtime or the deployed Worker is claimed. A check against the deployed Worker follows a deploy and is the owner's.
