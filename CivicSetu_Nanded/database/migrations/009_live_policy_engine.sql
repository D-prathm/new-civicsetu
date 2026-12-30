-- ============================================================================
-- Extension 01: Live Policy and Schema Changes (Additive & Reversible)
-- Preserves all existing CivicSetu tables, users, complaints, and ledger rows.
-- ============================================================================

-- 1. Policy Version Registry & Activation Log
CREATE TABLE IF NOT EXISTS public.policy_versions (
  id BIGSERIAL PRIMARY KEY,
  version_name TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT FALSE,
  is_reconstructed BOOLEAN NOT NULL DEFAULT FALSE,
  source_label TEXT NOT NULL DEFAULT 'upload',
  activated_by TEXT NOT NULL DEFAULT 'system',
  activated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  counts_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  notes TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_policy_versions_single_active
  ON public.policy_versions (is_active)
  WHERE is_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_policy_versions_activated_at
  ON public.policy_versions (activated_at DESC);

-- 2. Policy Departments (versioned by version_id, keyed by string department_id)
CREATE TABLE IF NOT EXISTS public.policy_departments (
  version_id BIGINT NOT NULL REFERENCES public.policy_versions(id) ON DELETE CASCADE,
  department_id TEXT NOT NULL,
  department_name TEXT NOT NULL,
  service_scope TEXT,
  jurisdiction_type TEXT,
  jurisdiction_mapping TEXT,
  contact_email_demo TEXT,
  contact_channel TEXT,
  mock_webhook_id TEXT,
  is_real_contact BOOLEAN NOT NULL DEFAULT FALSE,
  notes TEXT,
  PRIMARY KEY (version_id, department_id)
);

-- 3. Policy Categories (versioned by version_id, keyed by string category_id)
CREATE TABLE IF NOT EXISTS public.policy_categories (
  version_id BIGINT NOT NULL REFERENCES public.policy_versions(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL,
  category TEXT NOT NULL,
  subcategory TEXT NOT NULL,
  responsible_department_id TEXT NOT NULL,
  responsible_department TEXT NOT NULL,
  default_assignee TEXT NOT NULL,
  sla_days INT NOT NULL CHECK (sla_days > 0),
  sensitive BOOLEAN NOT NULL DEFAULT FALSE,
  identity_hiding BOOLEAN NOT NULL DEFAULT FALSE,
  default_priority TEXT NOT NULL DEFAULT 'MEDIUM',
  auto_resolution_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  policy_note TEXT,
  required_fields TEXT NOT NULL DEFAULT '',
  evidence_mode TEXT NOT NULL DEFAULT '',
  escalation_hours TEXT NOT NULL DEFAULT '24|12',
  PRIMARY KEY (version_id, category_id)
);

-- 4. Policy Local Rules (at most one row per exact (category_id, taluka) per version)
CREATE TABLE IF NOT EXISTS public.policy_local_rules (
  version_id BIGINT NOT NULL REFERENCES public.policy_versions(id) ON DELETE CASCADE,
  category_id TEXT NOT NULL,
  taluka TEXT NOT NULL,
  department_id TEXT NOT NULL,
  sla_days INT NOT NULL CHECK (sla_days > 0),
  require_review BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (version_id, category_id, taluka)
);

-- 5. Policy Intake Fields (source of truth for dynamic complaint schema)
CREATE TABLE IF NOT EXISTS public.policy_fields (
  version_id BIGINT NOT NULL REFERENCES public.policy_versions(id) ON DELETE CASCADE,
  field_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  field_type TEXT NOT NULL,
  constraint_rule TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (version_id, field_id)
);

-- 6. Policy Validation & Rejection Log (never stores citizen PII)
CREATE TABLE IF NOT EXISTS public.policy_validation_logs (
  id BIGSERIAL PRIMARY KEY,
  version_name TEXT NOT NULL,
  file_name TEXT NOT NULL,
  row_number INT,
  error_code TEXT NOT NULL,
  error_cause TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_policy_validation_logs_created
  ON public.policy_validation_logs (created_at DESC);

-- 7. Per-Ticket Policy Re-evaluation & Deadline History (preserves older deadlines & decisions)
CREATE TABLE IF NOT EXISTS public.ticket_policy_history (
  id BIGSERIAL PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES public.tickets(id) ON DELETE CASCADE,
  policy_version TEXT NOT NULL,
  event_type TEXT NOT NULL,
  department_id TEXT,
  department_name TEXT,
  duty_officer TEXT,
  sla_days INT,
  due_at TIMESTAMPTZ,
  requires_human_review BOOLEAN NOT NULL DEFAULT FALSE,
  identity_protected BOOLEAN NOT NULL DEFAULT FALSE,
  evidence_mode TEXT,
  escalation_hours TEXT,
  missing_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
  invalid_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ticket_policy_history_ticket
  ON public.ticket_policy_history (ticket_id, created_at DESC);

-- 8. Single-Trigger Escalation Guard (prevents duplicate escalation from same trigger)
CREATE TABLE IF NOT EXISTS public.ticket_escalation_events (
  id BIGSERIAL PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES public.tickets(id) ON DELETE CASCADE,
  trigger_key TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  from_level INT NOT NULL,
  to_level INT NOT NULL,
  window_hours INT,
  previous_due_at TIMESTAMPTZ,
  new_due_at TIMESTAMPTZ,
  human_intervention_flagged BOOLEAN NOT NULL DEFAULT FALSE,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (ticket_id, trigger_key)
);

-- 9. Additive, Non-Breaking Columns on Existing public.tickets
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS policy_version TEXT;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS category_id TEXT;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS taluka TEXT;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS department_id TEXT;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS answers_json JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS missing_fields JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS invalid_fields JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS requires_human_review BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS identity_protected BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS evidence_mode TEXT;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS escalation_hours TEXT DEFAULT '24|12';
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS due_at TIMESTAMPTZ;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS escalation_due_at TIMESTAMPTZ;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS human_intervention_required BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_tickets_policy_cat_taluka
  ON public.tickets (category_id, taluka)
  WHERE category_id IS NOT NULL;
