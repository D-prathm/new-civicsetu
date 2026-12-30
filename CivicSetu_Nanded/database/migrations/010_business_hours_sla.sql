-- ============================================================================
-- Session 02 (Prerequisite): Business-Hours SLA Engine & Holiday Calendar
-- Strictly additive & reversible (non-destructive). Preserves all existing data.
-- Office Schedule: Mon-Sat, 09:45 AM - 06:15 PM IST (Asia/Kolkata), Sunday off.
-- ============================================================================

-- 1. Official Holiday & Special Working Day Calendar (Administrator-Managed)
CREATE TABLE IF NOT EXISTS public.office_holidays (
  id BIGSERIAL PRIMARY KEY,
  holiday_date DATE NOT NULL,
  holiday_name TEXT NOT NULL,
  holiday_type TEXT NOT NULL CHECK (holiday_type IN ('public_holiday', 'local_holiday', 'special_working_day')),
  scope TEXT NOT NULL DEFAULT 'Maharashtra' CHECK (scope IN ('Maharashtra', 'Nanded', 'India')),
  source_reference TEXT NOT NULL DEFAULT 'Admin-verified official gazette',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Prevent duplicate active/historical calendar entries for the same date & scope
CREATE UNIQUE INDEX IF NOT EXISTS uq_office_holidays_date_scope
  ON public.office_holidays (holiday_date, scope);

CREATE INDEX IF NOT EXISTS idx_office_holidays_date_active
  ON public.office_holidays (holiday_date)
  WHERE is_active = TRUE;

-- 2. Historical Holiday Change Log (preserves every addition/update)
CREATE TABLE IF NOT EXISTS public.office_holiday_history (
  id BIGSERIAL PRIMARY KEY,
  holiday_id BIGINT REFERENCES public.office_holidays(id) ON DELETE SET NULL,
  holiday_date DATE NOT NULL,
  holiday_name TEXT NOT NULL,
  holiday_type TEXT NOT NULL,
  scope TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('CREATED', 'UPDATED', 'DEACTIVATED', 'REACTIVATED')),
  changed_by TEXT NOT NULL,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Additive Business-Hours SLA Columns on public.tickets
-- Preserves original created_at / created_at_epoch (submission time) separately from sla_start_at.
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS sla_start_at TIMESTAMPTZ;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS sla_hours NUMERIC(8,2);
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS deadline_history JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_tickets_due_at_open
  ON public.tickets (due_at)
  WHERE archived_at IS NULL AND status NOT IN ('Verified Fixed', 'Resolved');
