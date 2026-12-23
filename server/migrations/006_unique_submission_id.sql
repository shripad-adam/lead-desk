-- Enforce idempotency for client-supplied submission_id values while allowing NULL for legacy rows.
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
  ON leads(submission_id)
  WHERE submission_id IS NOT NULL;
