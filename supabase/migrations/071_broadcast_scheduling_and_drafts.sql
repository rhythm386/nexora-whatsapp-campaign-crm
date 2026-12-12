-- ============================================================
-- 071_broadcast_scheduling_and_drafts.sql
--
-- Supports reliable server-side campaign scheduling and full
-- draft reopening/editing:
--   1. Extends broadcasts.status CHECK constraint with 'cancelled'.
--   2. Adds scheduled_timezone, header_media_url, cancelled_at.
--   3. Adds partial index on (scheduled_at) WHERE status = 'scheduled'
--      for fast cron polling.
--
-- Backward-compatible and idempotent.
-- ============================================================

ALTER TABLE public.broadcasts
  ADD COLUMN IF NOT EXISTS scheduled_timezone TEXT,
  ADD COLUMN IF NOT EXISTS header_media_url TEXT,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

ALTER TABLE public.broadcasts
  DROP CONSTRAINT IF EXISTS broadcasts_status_check;
ALTER TABLE public.broadcasts
  ADD CONSTRAINT broadcasts_status_check
  CHECK (status IN ('draft', 'scheduled', 'sending', 'sent', 'failed', 'cancelled'));

CREATE INDEX IF NOT EXISTS idx_broadcasts_scheduled_due
  ON public.broadcasts(scheduled_at)
  WHERE status = 'scheduled';
