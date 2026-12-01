# Feed cursor: OpenSpec proposal

**Change ID:** `feed-cursor`
**Status:** DRAFT. Not approved. No code is implied until it is.
**Created:** 2026-11-20
**Ticket:** NOR-641 (child of NOR-640)

## Summary

Add two optional query parameters, `after_id` and `cursor`, to `GET /v1/feed`. With them a consumer reads events in increasing id order between its last position and an end point the server fixes when the walk starts, and the response says when that interval has been read completely. Without them, the feed behaves exactly as it does today.

## Why

A consumer that must not miss an event cannot get that guarantee from the feed as it is. The feed is ordered newest first and paged by page number. While a consumer walks pages, new events arrive at the head and shift every later page. A consumer can be made to re-read the same events indefinitely and never reach the ones it has not seen. Two designs for an unattended consumer tried to work around this on the client side and an independent review showed both wrong (NOR-640). The guarantee has to come from the server.

Today the parameters `after`, `since_id` and `from_event` are silently ignored: a request carrying any of them returns the newest events, the same as a request without them (measured against the live node on 2026-11-20). That silence is itself a hazard: a consumer that believes it is using a cursor is not.

## What exists (read from this repository at `0dd0f79`)

- `src/routes/feed.ts`: `GET /v1/feed` reads `audit_log` joined to `agents`, filters by optional `agent_id`, `event_type`, `since` (a timestamp, compared to `created_at`), orders by `created_at DESC`, and pages with `page` and `limit` (limit capped at 50 by `parsePagination`).
- In `fleet` and `company` modes the query is scoped to events whose actor belongs to the requester's owner (`isFeedScoped`, `a.owner_id = ?`).
- `migrations/0001_initial.sql`: `audit_log.id` is `INTEGER PRIMARY KEY AUTOINCREMENT`. Nothing in `src/` deletes from `audit_log`.
- The route is behind `authMiddleware` and the `feed` rate limit (60 requests a minute).

## The change

Revision 3 (2026-11-20). Review of revision 1: a cursor with no fixed end point can chase new events forever; an unscoped "oldest retained id" discloses cross-owner information; the cursor was not bound to its filters. Review of revision 2: a table-wide end point is itself cross-scope information and violates "no change to who may read what"; the filter fingerprint had no defined encoding; the tests did not exercise an existing consumer. All are answered below.

### Two request forms

**Start a walk:** `GET /v1/feed?after_id=<N>[&limit=<L>][&agent_id=…][&event_type=…]`

**Continue a walk:** `GET /v1/feed?cursor=<token>[&limit=<L>][&agent_id=…][&event_type=…]`

- `after_id`: a base-10 integer, 0 or greater, at most 2^53 − 1, digits only. Anything else (empty, negative, decimal, exponent form, a leading plus sign, whitespace, a repeated parameter) is a `400` naming the parameter. It is never treated as absent.
- `cursor`: the `next_cursor` string from the previous response of the same walk, unchanged. Its form is `v1.<after_id>.<through_id>.<filter_fingerprint>`, three fields the server parses and checks. A cursor that does not parse, whose `after_id` is greater than its `through_id`, or whose fingerprint does not match the `agent_id` and `event_type` sent with it and the requester's scope, is a `400`. The fingerprint is the first 16 hex characters of SHA-256 over the UTF-8 bytes of `JSON.stringify(["feed-cursor-v1", mode, ownerIdOrNull, agentIdOrNull, eventTypeOrNull])`: a fixed-length JSON array in which an absent value is the JSON `null` and a present value is a JSON string, so no two different filter sets can serialize to the same bytes. An empty-string parameter is treated as present and empty, as distinct from absent. It is a consistency check that stops a walk from silently changing filters midway. It is not a secret and not an authorization: every request is authenticated and scoped again, exactly as today.
- `after_id` and `cursor` together: a `400`.
- `limit`: as today, 1 to 50, default 20. It may differ between calls of one walk.
- `page`, `sort` or `since` together with `after_id` or `cursor`: a `400`.

### Behaviour

- **Starting a walk** fixes its end point. In one SQL statement the server reads `through_id` and the first page.
  - `through_id` is the greatest `id` among rows with `id > after_id` that pass **the same owner-visibility condition as the feed** (`a.owner_id = ?` in scoped modes; no condition in unscoped modes), computed **before** the optional `agent_id` and `event_type` filters. If no such row exists, `through_id` is `after_id` itself and the walk is complete at once.
  - The first page: rows with `after_id < id <= through_id` that pass exactly the same scoping and filters as the existing query, ordered by `id ASC`, at most `limit` rows.
  - A visible event committed after the walk starts has an id greater than `through_id` and is returned by the next walk. An end point computed inside the caller's own scope is sufficient for that; a table-wide maximum is not needed and is not read.
- **Continuing a walk** reads rows with `cursor.after_id < id <= cursor.through_id`, same scoping and filters, same order. `through_id` never changes during a walk.
- Events with an id above `through_id` are not part of this walk however fast they arrive. They belong to the next walk, which starts with `after_id` set to this walk's `through_id`.
- The scoping clause (`a.owner_id = ?` in scoped modes), authentication and the rate limit are the same code path as today. The cursor adds conditions and changes the order; it removes nothing.

### Response (both forms)

```json
{
  "ok": true,
  "data": {
    "events": [ { "id": 8511, "...": "as today" } ],
    "cursor": {
      "through_id": 8530,
      "next_cursor": "v1.8525.8530.3fa1c09b77e2d410",
      "done": false,
      "gap": false
    }
  }
}
```

- `events`: the same event shape as today.
- `through_id`: the walk's fixed end point.
- `done`: `true` when no matching row remains with an id at or below `through_id` beyond the last one returned. Determined by reading `limit + 1` rows within the bound, not by a count. When `done` is `true` the consumer has read every event visible to it with `after_id < id <= through_id`, and stores `through_id` as its position. With nothing visible above its position, `through_id` equals `after_id`, `done` is `true`, and the position stays where it was, which is correct: there was nothing to pass.
- `next_cursor`: present when `done` is `false`; `null` when `done` is `true`.
- `gap`: `true` when events at or below the walk's range may have been removed by retention, so the consumer cannot claim it has seen everything. Nothing prunes `audit_log` today and this proposal adds no retention state, so the implementation returns the literal `false` and carries a comment and a test that fix this contract: **a change that introduces pruning must add a recorded retention boundary and make `gap` true for any walk whose `after_id` is below it, in the same change.** The value is not inferred from the smallest surviving row.
- The `pagination` object is not present in a cursor response.

### What a caller learns that it could not learn before

Nothing outside its scope. `through_id` is an id of an event the caller can already read, or the caller's own `after_id` echoed back. No table-wide maximum, minimum or count is returned. A scoped caller with no visible events learns nothing about other owners' activity from either request form.

### Behaviour without `after_id` or `cursor`

Unchanged, byte for byte in shape: same query, same order, same `pagination` object. The unknown parameters `after`, `since_id` and `from_event` keep being ignored on this path, because existing consumers may send them.

## The guarantee, and what it rests on

A consumer that starts a walk with `after_id = P`, follows `next_cursor` with unchanged filters until `done` is `true`, and sees `gap` `false` throughout, has read every event visible to it with `P < id <= through_id`, each exactly once, in a finite number of calls bounded by the number of matching rows at the moment the walk started. Starting the next walk at `through_id` continues without overlap or omission.

It rests on two platform facts, to be re-read and cited with the date in the pull request as this repository requires:

1. SQLite `AUTOINCREMENT` on an `INTEGER PRIMARY KEY` assigns ids that only increase and are never reused (sqlite.org, "Autoincrement"). Ids are not necessarily consecutive, which the guarantee does not need.
2. A D1 database processes queries one at a time (Cloudflare D1 documentation, "Limits"), so a row with a smaller id cannot be committed after a row with a larger id has been read, and `through_id` read in the same statement as the first page is consistent with it.

Limit, the same as on the existing path: a row's visibility depends on its actor's current owner. If an agent's owner changes, earlier events can become visible or invisible after a walk has passed them.

## Out of scope

- Moving any existing consumer onto the cursor. Separate, later work.
- Pruning or retention for `audit_log`.
- Any change to authentication, tiers, rate limits, or which events exist.
- Push delivery, webhooks, or long polling.

## Tests the implementation must carry

- Neither parameter: responses for a fixed fixture are identical before and after the change, including when `after`, `since_id` or `from_event` are present.
- **Present consumer shape:** the repository's existing client, `scripts/MyceliaClient.ts`, is driven against the changed route with its existing feed call and its existing parsing of the response, and a fixture of the fleet listeners' request (`GET /v1/feed?limit=50`, reading `data.events[].id` and `data.pagination`) is parsed by a test written to that shape. Both pass unchanged.
- **New consumer shape:** a test consumer that implements the documented walk (start, follow `next_cursor`, stop at `done`, store `through_id`, start again) over a changing table.
- Start: ids in `(after_id, through_id]`, ascending, `limit` respected; `done` correct at exactly `limit`, `limit + 1`, and zero rows.
- Zero visible rows above the position, with other owners' rows present above it: `done` true, `through_id` equal to `after_id`, and the response is identical whether or not the other owners' rows exist (asserted by comparing the two responses).
- `through_id` is computed before `agent_id` and `event_type`: a walk filtered to an event type with no matches still ends at the greatest visible id, so its position advances.
- Fingerprint encoding: filter pairs that collide under naive concatenation (`agent_id=ab,event_type=c` against `agent_id=a,event_type=bc`), absent against empty, and values containing delimiters, each produce different fingerprints and a cross-use is a `400`.
- **Continuous writer:** rows inserted between every call of a walk, more per call than `limit`: the walk still ends, returns exactly the rows at or below its `through_id`, and none above it. The following walk returns the inserted rows.
- `through_id` and the first page come from one statement: a row inserted between "reading the end point" and "reading the page" cannot appear above `through_id` or be skipped (asserted by counting statements issued, or by a D1 stub that inserts between statements).
- Filters: continuing with a changed `agent_id` or `event_type` is a `400`; with the same filters it continues.
- A cursor from one owner used by another in a scoped mode is a `400`, and in no case returns the other owner's events.
- Scoping: a requester never receives another owner's events through either form, for every combination of filters.
- Each invalid `after_id` and each malformed `cursor` returns `400`; each forbidden combination returns `400`.
- `gap` is `false`, with the test named after the contract it fixes.
- Authentication and the rate limit apply to both forms as to the list path.

## Release

A code change to the live fleet bus. It reaches consumers only when the owner deploys the Worker. It adds no migration. The pull request stays open for the owner to merge, by this repository's rules.
