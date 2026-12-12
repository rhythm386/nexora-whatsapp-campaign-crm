-- ============================================================
-- 072_broadcast_execution_monitoring.sql
--
-- Adds campaign execution lifecycle timestamps for background
-- delivery monitoring:
--   - started_at:        when background delivery first began
--   - completed_at:      when delivery reached terminal status
--   - last_heartbeat_at: updated per batch during fan-out
--
-- Backward-compatible and idempotent.
-- ============================================================

ALTER TABLE public.broadcasts
  ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_broadcasts_sending_continuable
  ON public.broadcasts(updated_at)
  WHERE status = 'sending' AND scheduled_at IS NOT NULL;
