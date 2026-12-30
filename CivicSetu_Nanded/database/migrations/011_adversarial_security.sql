-- ============================================================================
-- Extension 02: Adversarial Inputs & Prompt Injection Protection
-- Strictly additive & reversible (non-destructive). Preserves all existing data.
-- ============================================================================

-- 1. Security Audit Log (masked actors only; never stores passwords, tokens, or citizen PII)
CREATE TABLE IF NOT EXISTS public.security_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  complaint_id TEXT,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source_channel TEXT NOT NULL DEFAULT 'complaint_submission',
  threat_types JSONB NOT NULL DEFAULT '[]'::jsonb,
  blocked_actions JSONB NOT NULL DEFAULT '[]'::jsonb,
  reason TEXT NOT NULL,
  processing_outcome TEXT NOT NULL,
  actor_masked TEXT NOT NULL DEFAULT 'masked_user',
  review_status TEXT NOT NULL DEFAULT 'flagged_for_review'
    CHECK (review_status IN ('flagged_for_review', 'reviewed_safe', 'escalated'))
);

CREATE INDEX IF NOT EXISTS idx_security_audit_logs_detected
  ON public.security_audit_logs (detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_security_audit_logs_complaint
  ON public.security_audit_logs (complaint_id)
  WHERE complaint_id IS NOT NULL;

-- 2. Additive Security Metadata Columns on public.tickets (hidden from citizens in view())
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS security_flagged BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS security_summary JSONB;
