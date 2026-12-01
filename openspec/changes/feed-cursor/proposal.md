# Feed cursor: OpenSpec proposal

**Change ID:** `feed-cursor`
**Status:** Approved by the owner on 2026-12-01
**Approval:** revision 6, about 22:25Z, the owner's words verbatim: "approve the bus cursor proposal". Merging, applying the migration and deploying remain the owner's acts.
**Created:** 2026-11-20
**Ticket:** NOR-641 (child of NOR-640)

## Summary

Add two optional query parameters, `after_id` and `through_id`, to `GET /v1/feed`. With them a consumer reads events in increasing id order between its last position and an end point the server fixes when the walk starts, and the response says when that interval has been read completely. Without them, the feed behaves exactly as it does today.

## Why

A consumer that must not miss an event cannot get that guarantee from the feed as it is. The feed is ordered newest first and paged by page number. While a consumer walks pages, new events arrive at the head and shift every later page. A consumer can be made to re-read the same events indefinitely and never reach the ones it has not seen. Two designs for an unattended consumer tried to work around this on the client side and an independent review showed both wrong (NOR-640). The guarantee has to come from the server.

Today the parameters `after`, `since_id` and `from_event` are silently ignored: a request carrying any of them returns the newest events, the same as a request without them (measured against the live node on 2026-11-20). That silence is itself a hazard: a consumer that believes it is using a cursor is not.

## What exists (read from this repository at `0dd0f79`)

- `src/routes/feed.ts`: `GET /v1/feed` reads `audit_log` joined to `agents`, filters by optional `agent_id`, `event_type`, `since` (a timestamp, compared to `created_at`), orders by `created_at DESC`, and pages with `page` and `limit` (limit capped at 50 by `parsePagination`).
- In `fleet` and `company` modes the query is scoped to events whose actor belongs to the requester's owner (`isFeedScoped`, `a.owner_id = ?`).
- `migrations/0001_initial.sql`: `audit_log.id` is `INTEGER PRIMARY KEY AUTOINCREMENT`. Nothing in `src/` deletes from `audit_log`.
- The route is behind `authMiddleware` and the `feed` rate limit (60 requests a minute).

## The change

Revision 4 (2026-11-20). Three design reviews shaped it. Review 1: a cursor with no fixed end point can chase new events forever; an unscoped "oldest retained id" discloses cross-owner information. Review 2: a table-wide end point is itself cross-scope information. Review 3: a position stored after a filtered walk is not bound to that filter, so the next walk can start with a different filter and silently skip events; and a truncated hash does not bind filters.

Revision 4 answers review 3 by removing the thing that needed binding: **the cursor reads the caller's whole visible stream and accepts no filters.** A position is then a property of the stream, not of a filter, and there is nothing to mismatch. A consumer that wants one event type filters what it receives.

### Two request forms

**Start a walk:** `GET /v1/feed?after_id=<N>[&limit=<L>]`

**Continue a walk:** `GET /v1/feed?after_id=<M>&through_id=<T>[&limit=<L>]`

- `after_id` and `through_id`: base-10 integers, 0 or greater, at most 2^53 − 1, digits only. Anything else (empty, negative, decimal, exponent form, a leading plus sign, whitespace, a repeated parameter) is a `400` naming the parameter. Neither is ever treated as absent.
- `through_id` without `after_id`, or `through_id` less than `after_id`: a `400`.
- `limit`: as today, 1 to 50, default 20. It may differ between calls of one walk.
- **`agent_id`, `event_type`, `since`, `page` or `sort` together with `after_id`: a `400`** that says the cursor reads the whole visible stream and takes no filters. They are not ignored.

### Behaviour

- **Starting a walk** (no `through_id`) fixes its end point. In one SQL statement the server reads the end point and the first page.
  - The end point is the greatest `id` among rows with `id > after_id` that pass **the same owner-visibility condition as the feed** (`a.owner_id = ?` in scoped modes; no condition in unscoped modes). If no such row exists, the end point is `after_id` itself and the walk is complete at once.
  - The first page: visible rows with `after_id < id <= end point`, ordered by `id ASC`, at most `limit` rows.
- **Continuing a walk** reads visible rows with `after_id < id <= through_id`, same order, where `after_id` is the id of the last event the consumer received and `through_id` is the end point the server returned when the walk started. The server does not trust `through_id` for anything except as an upper bound on ids: a caller that sends a larger or smaller value gets exactly the visible rows in the range it asked for, which it could also get by starting a walk. It cannot widen what it may read.
- A visible event committed after a walk starts has an id greater than that walk's end point and is returned by the next walk, which starts with `after_id` set to the end point.
- The scoping clause, authentication and the rate limit are the same code path as today. The cursor adds conditions and changes the order; it removes nothing.

### Response (both forms)

```json
{
  "ok": true,
  "data": {
    "events": [{ "id": 8511, "...": "as today" }],
    "cursor": {
      "after_id": 8510,
      "through_id": 8530,
      "last_id": 8525,
      "done": false,
      "gap": false
    }
  }
}
```

- `events`: the same event shape as today.
- `after_id`: the value received, echoed.
- `through_id`: the walk's end point. On a start, the value the server fixed. On a continuation, the value received, echoed.
- `last_id`: the id of the last event in `events`, or `after_id` when `events` is empty. To continue, the consumer sends `after_id=<last_id>&through_id=<through_id>`.
- `done`: `true` when no visible row remains with `last_id < id <= through_id`. Determined by reading `limit + 1` rows within the bound, not by a count. When `done` is `true` the consumer has read every event visible to it between the walk's starting `after_id` and `through_id`, and stores `through_id` as its position.
- `gap`: `true` when **this request's** `after_id` is below the stored completeness boundary (next section). `false` otherwise. It is computed from stored state on every cursor request, in the same SQL statement as the rows it accompanies. It is never a literal. It is a per-request verdict: the server does not know where a walk started. **A consumer keeps the logical OR of every `gap` it sees during a walk, and a walk in which any response had `gap: true` is not complete.** Because `after_id` only increases within a walk, the starting request has the smallest `after_id` and is the first to report a boundary that is already ahead of the consumer; a boundary advanced during the walk is reported by the next continuation whose `after_id` is below it.
- The `pagination` object is not present in a cursor response.

### The completeness boundary (one migration)

Revision 5 (2026-11-20). Review 4 found that a literal `gap: false` is not evidence: the absence of deleting code today does not prove that no row was ever removed, and a table that lost its early rows looks the same as one that never had them. The server needs stored state to make the claim.

- A new table, `feed_history`, with exactly one row (`id INTEGER PRIMARY KEY CHECK (id = 1)`), holding `complete_from_id INTEGER NOT NULL` and `set_at TEXT NOT NULL`.
- The migration creates the table and inserts the row with `complete_from_id` set to the greatest `id` in `audit_log` at the moment the migration runs (0 when the table is empty), in the same migration statement batch.
- Meaning: **the server claims that no `audit_log` row with an id greater than `complete_from_id` has ever been removed.** It makes no claim about ids at or below it. History before this feature existed is not certified.
- `gap` is `true` exactly when the request's `after_id < complete_from_id`. A consumer that starts from 0, or from any position older than the boundary, is told so on the starting response.
- **One statement per cursor request.** Revision 6 (2026-11-20), answering review 5: every cursor request, start or continuation, derives the boundary, the scoped end point (on a start), the `limit + 1` rows and therefore `done`, from a single SQL statement, so they come from one snapshot. A boundary read in one statement and rows read in another is not a conforming implementation: a pruning transaction between the two could remove an unread row and the response would still say `gap: false`.
- A cursor request that finds no `feed_history` row (the code deployed before the migration was applied) fails with a `503` naming the missing boundary. It does not fall back to `false`. The list path without `after_id` is unaffected and keeps working.
- The contract for any later change that removes rows from `audit_log`: it advances `complete_from_id` to at least the greatest removed id, in the same transaction as the removal. A test in this change fixes that contract by asserting `gap` flips when the boundary is advanced past a position.
- `complete_from_id` is never returned in any response.

### What a caller learns that it could not learn before

About other owners' events: nothing, with one stated exception. `through_id` is an id of an event the caller can already read, or a number the caller sent. No table-wide maximum, minimum or count is returned. A scoped caller with no visible events gets the same response whether or not other owners have events.

The exception, accepted in writing by the author of the "no change to who may read what" requirement (NOR-641, 2026-11-20): on a deployment with more than one owner, any caller of the cursor can learn the event id the table had reached when this feature was installed, by trying start positions and watching `gap` change. It is one fixed number about the table at one past moment. It names no event, no owner and no content, it never changes after the migration, and a caller already sees roughly where it lies from the ids on its own events. Nothing else about other owners' events is exposed by `gap`.

### Behaviour without `after_id`

Unchanged, byte for byte in shape: same query, same order, same `pagination` object, same filters. The unknown parameters `after`, `since_id` and `from_event` keep being ignored on this path, because existing consumers may send them. `through_id` without `after_id` is the one new error on this path, and no existing consumer sends it.

## The guarantee, and what it rests on

A consumer that starts a walk with `after_id = P`, continues with `after_id = last_id` and the returned `through_id` until `done` is `true`, and sees `gap` `false` on every response of the walk, has read every event visible to it with `P < id <= through_id`, each exactly once, in a number of calls bounded by the number of visible rows in that range when the walk started. Starting the next walk at `through_id` continues without overlap or omission. There is one stream per caller and no filter, so a stored position means the same thing on every later call.

It rests on two platform facts, to be re-read and cited with the date in the pull request as this repository requires:

1. SQLite `AUTOINCREMENT` on an `INTEGER PRIMARY KEY` assigns ids that only increase and are never reused (sqlite.org, "Autoincrement"). Ids are not necessarily consecutive, which the guarantee does not need.
2. A D1 database processes queries one at a time (Cloudflare D1 documentation, "Limits"), so a row with a smaller id cannot be committed after a row with a larger id has been read, and the end point read in the same statement as the first page is consistent with it.

Limit, the same as on the existing path: a row's visibility depends on its actor's current owner. If an agent's owner changes, earlier events can become visible or invisible after a walk has passed them.

## Out of scope

- Moving any existing consumer onto the cursor. Separate, later work.
- Pruning or retention for `audit_log`. This change adds the boundary a pruning job must maintain, and no pruning.
- Certifying history from before the boundary. A consumer that needs older events reads them through the list path and is told by `gap` that the server does not vouch for their completeness.
- Any change to authentication, tiers, rate limits, or which events exist.
- Push delivery, webhooks, or long polling.

## Tests the implementation must carry

- No `after_id`: responses for a fixed fixture are identical before and after the change, with every existing filter, and when `after`, `since_id` or `from_event` are present.
- **Present consumer shape:** the repository's existing client, `scripts/MyceliaClient.ts`, is driven against the changed route with its existing feed call and its existing parsing of the response; and a fixture of the fleet listeners' request (`GET /v1/feed?limit=50`, reading `data.events[].id` and `data.pagination`) is parsed by a test written to that shape. Both pass unchanged.
- **New consumer shape:** a test consumer that implements the documented walk (start, continue with `last_id` and `through_id`, stop at `done`, store `through_id`, start again) over a changing table reads every visible row exactly once.
- Start: ids in `(after_id, through_id]`, ascending, `limit` respected; `done` correct at exactly `limit`, `limit + 1`, and zero rows.
- **Continuous writer:** rows inserted between every call of a walk, more per call than `limit`: the walk still ends, returns exactly the visible rows at or below its end point, and none above it. The following walk returns the inserted rows.
- The end point and the first page come from one statement (asserted by counting statements issued, or by a D1 stub that inserts between statements).
- Nothing visible above the position, with other owners' rows present above it: `done` true, `through_id` equal to `after_id`, and the response identical whether or not the other owners' rows exist (asserted by comparing the two responses).
- Scoping: a requester never receives another owner's events through either form, including when it sends a `through_id` far above anything it can see.
- A filter or paging parameter with `after_id` is a `400`, one test per parameter. Each invalid `after_id` and `through_id`, `through_id` alone, and `through_id < after_id` is a `400`.
- `gap`: `false` for a request whose `after_id` is at or above the boundary; `true` for one below it; for a previously clean position it becomes `true` once the boundary is advanced past it (the pruning contract). The documented test consumer ORs `gap` across a walk and refuses to store its position when any response had it.
- **One statement:** a D1 stub that deletes an unread row and advances the boundary between any two statements of one request cannot produce `gap: false` with that row missing; asserted by counting the statements a cursor request issues (exactly one) and by the stub.
- No `feed_history` row: a cursor request is a `503` and never reports `gap: false`; the list path still answers.
- The migration on an empty table sets the boundary to 0; on a populated fixture, to the greatest id; running the migration file twice does not create a second row or move the boundary.
- `complete_from_id` appears in no response body or header (asserted by searching every response the tests produce).
- Authentication and the rate limit apply to both forms as to the list path.

## Release

A code change to the live fleet bus, with one migration. Three steps, each the owner's by this repository's rules, in this order: merge the pull request; apply the migration to the database; deploy the Worker. Applying the migration first matters: the cursor path answers `503` until the boundary row exists, and the list path is unaffected at every step, so no existing consumer is disturbed whichever order mistakes happen in.
