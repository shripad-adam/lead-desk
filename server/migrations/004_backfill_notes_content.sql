-- Backfill notes.content from legacy notes.body for rows missed by 003_notes_content.sql,
-- which mistakenly used `WHERE content IS NOT NULL` instead of `WHERE content IS NULL`.
UPDATE notes SET content = body WHERE content IS NULL;
