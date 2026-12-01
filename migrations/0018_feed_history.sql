-- 0018: feed completeness boundary for the GET /v1/feed cursor (NOR-641, openspec/changes/feed-cursor).
--
-- One row, id = 1. complete_from_id is the greatest audit_log.id at the moment this migration runs (0 when
-- audit_log is empty). The server claims that no audit_log row with an id greater than complete_from_id has
-- ever been removed; it makes no claim at or below it. A cursor request whose after_id is below the boundary
-- is answered with gap = true. Any later change that removes audit_log rows must advance complete_from_id to
-- at least the greatest removed id, in the same transaction as the removal.
--
-- Safe to run twice: the table is created only if absent and the row is inserted only if absent, so a second
-- run neither adds a row nor moves the boundary (not INSERT OR REPLACE, which would move it).

CREATE TABLE IF NOT EXISTS feed_history (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  complete_from_id INTEGER NOT NULL,
  set_at           TEXT NOT NULL
);

INSERT INTO feed_history (id, complete_from_id, set_at)
SELECT 1,
       (SELECT COALESCE(MAX(id), 0) FROM audit_log),
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE NOT EXISTS (SELECT 1 FROM feed_history WHERE id = 1);
