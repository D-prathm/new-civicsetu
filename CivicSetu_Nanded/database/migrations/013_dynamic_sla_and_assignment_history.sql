-- Migration 013: Stage 1 (Dynamic SLA Calculation) & Stage 2 (Automatic Department Assignment History)
-- Strictly additive & reversible. Zero DROP TABLE statements. Preserves all existing complaints & Extensions 01-03.

ALTER TABLE public.tickets
  ADD COLUMN IF NOT EXISTS sla_days INTEGER,
  ADD COLUMN IF NOT EXISTS sla_policy_source TEXT,
  ADD COLUMN IF NOT EXISTS assignment_policy_source TEXT;

CREATE TABLE IF NOT EXISTS public.department_assignment_history (
  id SERIAL PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES public.tickets(id) ON DELETE CASCADE,
  previous_department_id TEXT,
  previous_department TEXT,
  new_department_id TEXT,
  new_department TEXT NOT NULL,
  reason TEXT NOT NULL,
  policy_source TEXT NOT NULL DEFAULT 'category_default',
  changed_by_user_id INTEGER,
  changed_by_name TEXT,
  changed_by_role TEXT,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_dept_assign_hist_ticket
  ON public.department_assignment_history (ticket_id, changed_at DESC);
