-- ============================================================
-- 070_contact_consent.sql — Explicit WhatsApp marketing consent
--
-- Adds persistent, evidence-backed consent fields to `contacts`:
--   - consent_status: 'unknown' (default) | 'opted_in' | 'opted_out'
--   - consent_at:     when explicit opt-in was recorded
--   - consent_source: how opt-in was collected (e.g., web_form, csv_import, paper_form)
--   - consent_evidence: optional reference ID / URL / note supporting opt-in
--   - opted_out_at:   when opt-out was recorded
--
-- Constraints guarantee that 'opted_in' cannot be stored without a
-- consent_at timestamp and a non-empty consent_source, and 'opted_out'
-- cannot be stored without an opted_out_at timestamp.
--
-- Backward-compatible and idempotent.
-- ============================================================

ALTER TABLE public.contacts
  ADD COLUMN IF NOT EXISTS consent_status TEXT NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS consent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS consent_source TEXT,
  ADD COLUMN IF NOT EXISTS consent_evidence TEXT,
  ADD COLUMN IF NOT EXISTS opted_out_at TIMESTAMPTZ;

ALTER TABLE public.contacts
  DROP CONSTRAINT IF EXISTS contacts_consent_status_check;
ALTER TABLE public.contacts
  ADD CONSTRAINT contacts_consent_status_check
  CHECK (consent_status IN ('opted_in', 'opted_out', 'unknown'));

ALTER TABLE public.contacts
  DROP CONSTRAINT IF EXISTS contacts_opted_in_requires_evidence;
ALTER TABLE public.contacts
  ADD CONSTRAINT contacts_opted_in_requires_evidence
  CHECK (
    consent_status <> 'opted_in'
    OR (
      consent_at IS NOT NULL
      AND consent_source IS NOT NULL
      AND length(trim(consent_source)) > 0
    )
  );

ALTER TABLE public.contacts
  DROP CONSTRAINT IF EXISTS contacts_opted_out_requires_timestamp;
ALTER TABLE public.contacts
  ADD CONSTRAINT contacts_opted_out_requires_timestamp
  CHECK (
    consent_status <> 'opted_out'
    OR opted_out_at IS NOT NULL
  );

CREATE INDEX IF NOT EXISTS idx_contacts_account_consent
  ON public.contacts(account_id, consent_status);
