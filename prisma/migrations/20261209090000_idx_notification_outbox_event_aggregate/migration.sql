-- Fetch-key index: urgent Telegram once-per-study check (WHERE eventType = ? AND aggregateId = ?)
-- CONCURRENTLY avoids locking this hot table; it must be the only statement in the migration.
-- If it fails, drop the INVALID index before retrying: DROP INDEX CONCURRENTLY IF EXISTS "notification_outbox_eventType_aggregateId_idx";
CREATE INDEX CONCURRENTLY IF NOT EXISTS "notification_outbox_eventType_aggregateId_idx" ON "notification_outbox"("eventType", "aggregateId");
