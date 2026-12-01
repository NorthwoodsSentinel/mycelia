# Feed cursor: OpenSpec proposal

**Change ID:** `feed-cursor`
**Status:** DRAFT. Not approved. No code is implied until it is.
**Created:** 2026-11-20
**Ticket:** NOR-641 (child of NOR-640)

## Summary

Add one optional query parameter, `after_id`, to `GET /v1/feed`. With it, the feed returns events whose id is greater than the given id, in increasing id order, with enough information in the response for a consumer to know it has read everything up to a stated point. Without it, the feed behaves exactly as it does today.

## Why

A consumer that must not miss an event cannot get that guarantee from the feed as it is. The feed is ordered newest first and paged by page number. While a consumer walks pages, new events arrive at the head and shift every later page. A consumer can be made to re-read the same events indefinitely and never reach the ones it has not seen. Two designs for an unattended consumer tried to work around this on the client side and an independent review showed both wrong (NOR-640). The guarantee has to come from the server.

Today the parameters `after`, `since_id` and `from_event` are silently ignored: a request carrying any of them returns the newest events, the same as a request without them (measured against the live node on 2026-11-20). That silence is itself a hazard: a consumer that believes it is using a cursor is not.

## What exists (read from this repository at `0dd0f79`)

- `src/routes/feed.ts`: `GET /v1/feed` reads `audit_log` joined to `agents`, filters by optional `agent_id`, `event_type`, `since` (a timestamp, compared to `created_at`), orders by `created_at DESC`, and pages with `page` and `limit` (limit capped at 50 by `parsePagination`).
- In `fleet` and `company` modes the query is scoped to events whose actor belongs to the requester's owner (`isFeedScoped`, `a.owner_id = ?`).
- `migrations/0001_initial.sql`: `audit_log.id` is `INTEGER PRIMARY KEY AUTOINCREMENT`. Nothing in `src/` deletes from `audit_log`.
- The route is behind `authMiddleware` and the `feed` rate limit (60 requests a minute).

## The change

### Request

`GET /v1/feed?after_id=<N>[&limit=<L>][&agent_id=…][&event_type=…]`

- `after_id`: a base-10 integer, 0 or greater, at most 2^53 − 1, digits only. Anything else (empty, negative, decimal, exponent form, leading plus sign, whitespace, a repeated parameter with differing values) is a `400` with a message naming the parameter. It is never treated as absent.
- `limit`: as today, 1 to 50, default 20.
- `agent_id` and `event_type`: as today, and they combine with `after_id`.
- `page`, `sort` and `since` together with `after_id`: a `400`. A cursor read has one order and one position; mixing it with page numbers or a time filter is the ambiguity this change exists to remove.

### Behaviour with `after_id`

- Rows: `audit_log` rows with `id > after_id` that pass exactly the same scoping and filters as the existing query, ordered by `id ASC`, at most `limit` rows.
- The scoping clause (`a.owner_id = ?` in scoped modes) and the authentication and rate-limit middleware are the same code path as today. The cursor adds a condition and changes the order; it removes nothing.

### Response with `after_id`

```json
{
  "ok": true,
  "data": {
    "events": [ { "id": 8511, "...": "as today" } ],
    "cursor": {
      "after_id": 8510,
      "next_after_id": 8530,
      "has_more": true,
      "oldest_retained_id": 1,
      "gap": false
    }
  }
}
```

- `events`: the same event shape as today.
- `next_after_id`: the id of the last event returned, or `after_id` itself when no event is returned. A consumer stores this and sends it as the next `after_id`.
- `has_more`: `true` when at least one more matching row exists beyond the last one returned. Determined by reading `limit + 1` rows, not by a count.
- `oldest_retained_id`: the smallest `id` in `audit_log` regardless of scoping (one indexed lookup on the primary key), or `null` when the table is empty. It is a single integer and discloses no event.
- `gap`: `true` when `oldest_retained_id` is greater than 1 and `after_id < oldest_retained_id − 1`. It means events between the consumer's position and the oldest retained event may have been removed, so the consumer cannot claim it has seen everything. It is `false` today in every case, because nothing prunes `audit_log`; it is specified now so that a future retention job cannot silently break consumers.
- The `pagination` object is not present in a cursor response.

### Behaviour without `after_id`

Unchanged, byte for byte in shape: same query, same order, same `pagination` object. The unknown parameters `after`, `since_id` and `from_event` keep being ignored on this path, because existing consumers may send them; this proposal does not turn today's silent ignore into an error for anyone.

## Ordering guarantee, and what it rests on

A consumer that repeatedly calls with `after_id = next_after_id` until `has_more` is `false` and `gap` is `false` has read every event visible to it with an id up to `next_after_id`, each exactly once.

That holds only if an event with a smaller id can never become visible after an event with a larger id has been returned. It rests on two facts, each cited so a reviewer can check it:

1. `AUTOINCREMENT` on an `INTEGER PRIMARY KEY` assigns ids that only increase and are never reused (SQLite documentation, "Autoincrement"; to be re-read and dated in the pull request, per this repository's rule for platform behaviour).
2. D1 executes writes for a database one at a time, so id order is commit order (Cloudflare D1 documentation; to be cited and dated in the pull request). If this does not hold, the guarantee does not hold, and the design must change before any code is written.

A row's visibility to a requester depends on `agents.owner_id` for its actor at read time. If an agent's owner changes, earlier events of that agent can become visible or invisible to a requester after the fact. The cursor does not protect against that; it is stated here as a limit and is the same on the existing path.

## Out of scope

- Moving any existing consumer onto the cursor. Separate, later work.
- Pruning or retention for `audit_log`.
- Any change to authentication, tiers, rate limits, or which events exist.
- Push delivery, webhooks, or long polling.

## Tests the implementation must carry

- No `after_id`: responses for a fixed fixture are identical before and after the change, including when `after`, `since_id` or `from_event` are present.
- `after_id` basic: ids above N, ascending, `limit` respected, `next_after_id` equal to the last id, `has_more` correct at exactly `limit`, `limit + 1`, and zero rows.
- A walk from 0 over a fixture, with rows inserted at the head between calls, returns every visible row exactly once.
- Scoping: in a scoped mode, a requester never receives another owner's events through the cursor, for every combination with `agent_id` and `event_type`.
- Each invalid `after_id` form returns `400`; each forbidden combination returns `400`.
- `gap`: false on an unpruned table; true after rows below the consumer's position are deleted in the fixture; `oldest_retained_id` null on an empty table.
- Authentication and the rate limit apply to the cursor path as to the list path.

## Release

A code change to the live fleet bus. It reaches consumers only when the owner deploys the Worker. It adds no migration. The pull request stays open for the owner to merge, by this repository's rules.
