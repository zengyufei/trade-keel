-- K1 schema v1 (#15), Down.
-- Drops every object v1 created, in dependency order. schema_migration is
-- created and owned by the migration runner and is deliberately kept so that
-- `migrate status` can report version 0 on an empty baseline.

DROP TABLE IF EXISTS backfill_cursor;
DROP TABLE IF EXISTS collect_task;
DROP TABLE IF EXISTS candle;
