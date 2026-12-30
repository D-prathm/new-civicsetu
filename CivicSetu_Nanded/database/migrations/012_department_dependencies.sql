-- ============================================================================
-- Extension 03: Department Dependencies & Hand-Off Loops (Additive Migration)
-- Preserves all existing CivicSetu tables, complaints, policies, SLA, & audits.
-- ============================================================================

-- 1. Configurable Loop-Detection Thresholds (single active settings row)
CREATE TABLE IF NOT EXISTS public.workflow_config (
  id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  max_pair_ping_pong INT NOT NULL DEFAULT 2 CHECK (max_pair_ping_pong >= 1 AND max_pair_ping_pong <= 10),
  max_task_handoffs INT NOT NULL DEFAULT 4 CHECK (max_task_handoffs >= 2 AND max_task_handoffs <= 20),
  max_repeated_same_return INT NOT NULL DEFAULT 2 CHECK (max_repeated_same_return >= 1 AND max_repeated_same_return <= 10),
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.workflow_config (id, max_pair_ping_pong, max_task_handoffs, max_repeated_same_return, updated_by)
VALUES (1, 2, 4, 2, 'system')
ON CONFLICT (id) DO NOTHING;

-- 2. Parent Complaint Multi-Department Workflows (1 active workflow per ticket)
CREATE TABLE IF NOT EXISTS public.complaint_workflows (
  id BIGSERIAL PRIMARY KEY,
  ticket_id TEXT NOT NULL UNIQUE REFERENCES public.tickets(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'COMPLETED', 'ESCALATED', 'ON_HOLD')),
  loop_detected BOOLEAN NOT NULL DEFAULT FALSE,
  supervisor_review_required BOOLEAN NOT NULL DEFAULT FALSE,
  supervisor_review_reason TEXT,
  created_by_user_id INT REFERENCES public.users(id) ON DELETE SET NULL,
  created_by_name TEXT NOT NULL DEFAULT 'system',
  idempotency_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_complaint_workflows_status
  ON public.complaint_workflows (status, supervisor_review_required);

-- 3. Linked Department Tasks under a Parent Complaint Workflow
CREATE TABLE IF NOT EXISTS public.department_tasks (
  id BIGSERIAL PRIMARY KEY,
  workflow_id BIGINT NOT NULL REFERENCES public.complaint_workflows(id) ON DELETE CASCADE,
  ticket_id TEXT NOT NULL REFERENCES public.tickets(id) ON DELETE CASCADE,
  task_code TEXT NOT NULL,
  department_id TEXT NOT NULL,
  department_name TEXT NOT NULL,
  assigned_officer_id TEXT,
  assigned_officer_name TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'READY'
    CHECK (status IN (
      'BLOCKED',
      'READY',
      'ASSIGNED',
      'IN_PROGRESS',
      'WAITING_FOR_DEPENDENCY',
      'PENDING_VERIFICATION',
      'COMPLETED',
      'REJECTED',
      'ESCALATED'
    )),
  requires_verification BOOLEAN NOT NULL DEFAULT FALSE,
  verification_status TEXT NOT NULL DEFAULT 'NOT_REQUIRED'
    CHECK (verification_status IN ('NOT_REQUIRED', 'PENDING', 'VERIFIED', 'REJECTED')),
  verified_by TEXT,
  verified_at TIMESTAMPTZ,
  sla_hours NUMERIC(8,2) NOT NULL DEFAULT 8.5 CHECK (sla_hours > 0),
  sla_start_at TIMESTAMPTZ,
  due_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  evidence_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  completion_note TEXT,
  deadline_history JSONB NOT NULL DEFAULT '[]'::jsonb,
  return_count INT NOT NULL DEFAULT 0,
  handoff_count INT NOT NULL DEFAULT 0,
  supervisor_review_required BOOLEAN NOT NULL DEFAULT FALSE,
  escalation_reason TEXT,
  idempotency_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workflow_id, task_code)
);

CREATE INDEX IF NOT EXISTS idx_department_tasks_workflow
  ON public.department_tasks (workflow_id, status);
CREATE INDEX IF NOT EXISTS idx_department_tasks_ticket
  ON public.department_tasks (ticket_id);
CREATE INDEX IF NOT EXISTS idx_department_tasks_dept_status
  ON public.department_tasks (department_id, status);
CREATE INDEX IF NOT EXISTS idx_department_tasks_officer
  ON public.department_tasks (assigned_officer_id, status);

-- 4. Directed Task Dependencies (prerequisite must reach COMPLETED before dependent can start)
CREATE TABLE IF NOT EXISTS public.task_dependencies (
  id BIGSERIAL PRIMARY KEY,
  workflow_id BIGINT NOT NULL REFERENCES public.complaint_workflows(id) ON DELETE CASCADE,
  prerequisite_task_id BIGINT NOT NULL REFERENCES public.department_tasks(id) ON DELETE CASCADE,
  dependent_task_id BIGINT NOT NULL REFERENCES public.department_tasks(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (prerequisite_task_id, dependent_task_id),
  CHECK (prerequisite_task_id <> dependent_task_id)
);

CREATE INDEX IF NOT EXISTS idx_task_dependencies_workflow
  ON public.task_dependencies (workflow_id);
CREATE INDEX IF NOT EXISTS idx_task_dependencies_dependent
  ON public.task_dependencies (dependent_task_id);

-- 5. Department Hand-Off Ledger (tracks every transfer, return, unlock, and blocked loop)
CREATE TABLE IF NOT EXISTS public.department_hand_offs (
  id BIGSERIAL PRIMARY KEY,
  workflow_id BIGINT NOT NULL REFERENCES public.complaint_workflows(id) ON DELETE CASCADE,
  task_id BIGINT NOT NULL REFERENCES public.department_tasks(id) ON DELETE CASCADE,
  ticket_id TEXT NOT NULL REFERENCES public.tickets(id) ON DELETE CASCADE,
  from_department_id TEXT,
  from_department_name TEXT,
  to_department_id TEXT NOT NULL,
  to_department_name TEXT NOT NULL,
  handoff_type TEXT NOT NULL
    CHECK (handoff_type IN (
      'INITIAL_ASSIGN',
      'DEPENDENCY_UNLOCK',
      'TRANSFER',
      'RETURN',
      'LOOP_BLOCKED',
      'SUPERVISOR_OVERRIDE'
    )),
  reason TEXT NOT NULL DEFAULT '',
  actor_user_id INT REFERENCES public.users(id) ON DELETE SET NULL,
  actor_name TEXT NOT NULL DEFAULT 'system',
  is_loop_flagged BOOLEAN NOT NULL DEFAULT FALSE,
  idempotency_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_department_handoffs_task
  ON public.department_hand_offs (task_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_department_handoffs_ticket
  ON public.department_hand_offs (ticket_id, created_at DESC);

-- 6. Workflow Audit Events (chronological log of transitions, deadlines, and loop alerts)
CREATE TABLE IF NOT EXISTS public.workflow_events (
  id BIGSERIAL PRIMARY KEY,
  workflow_id BIGINT NOT NULL REFERENCES public.complaint_workflows(id) ON DELETE CASCADE,
  task_id BIGINT REFERENCES public.department_tasks(id) ON DELETE SET NULL,
  ticket_id TEXT NOT NULL REFERENCES public.tickets(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  actor_name TEXT NOT NULL DEFAULT 'system',
  details TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_workflow_events_ticket
  ON public.workflow_events (ticket_id, created_at DESC);

-- 7. Additive Notification Deduplication Key on Existing public.notifications
ALTER TABLE public.notifications
  ADD COLUMN IF NOT EXISTS dedupe_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_notifications_dedupe_key
  ON public.notifications (user_id, dedupe_key)
  WHERE dedupe_key IS NOT NULL;

-- 8. Row Level Security on new tables (consistent with 005_enable_rls.sql)
ALTER TABLE public.workflow_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.complaint_workflows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.department_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_dependencies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.department_hand_offs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_events ENABLE ROW LEVEL SECURITY;
