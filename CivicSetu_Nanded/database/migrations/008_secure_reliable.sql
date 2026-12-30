-- Device list, archiving, append-only audit log and statistics view. Safe to run repeatedly.
ALTER TABLE public.user_sessions ADD COLUMN IF NOT EXISTS id BIGSERIAL;
ALTER TABLE public.user_sessions ADD COLUMN IF NOT EXISTS user_agent TEXT;
ALTER TABLE public.user_sessions ADD COLUMN IF NOT EXISTS ip TEXT;
ALTER TABLE public.user_sessions ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ;

ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_tickets_live ON public.tickets (created_at DESC) WHERE archived_at IS NULL;

CREATE TABLE IF NOT EXISTS public.audit_log (
  id BIGSERIAL PRIMARY KEY, ts BIGINT NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, target TEXT NOT NULL DEFAULT '', hash TEXT NOT NULL);
ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;
CREATE OR REPLACE FUNCTION public.audit_is_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'audit_log is append-only'; END $$;
CREATE OR REPLACE TRIGGER trg_audit_rows BEFORE UPDATE OR DELETE ON public.audit_log
  FOR EACH ROW EXECUTE FUNCTION public.audit_is_append_only();
CREATE OR REPLACE TRIGGER trg_audit_truncate BEFORE TRUNCATE ON public.audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_is_append_only();

CREATE MATERIALIZED VIEW IF NOT EXISTS public.department_stats AS
  SELECT department,
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE status IN ('Verified Fixed','Resolved'))::int AS resolved,
         COUNT(*) FILTER (WHERE escalated)::int AS escalated,
         ROUND((AVG(resolved_at_epoch - created_at_epoch) FILTER (WHERE resolved_at_epoch IS NOT NULL) / 3600.0)::numeric, 1)::float AS avg_hours
  FROM public.tickets GROUP BY department;
CREATE UNIQUE INDEX IF NOT EXISTS uq_department_stats ON public.department_stats (department);
-- Views have no row level security, so keep Supabase's browser roles out.
DO $$ DECLARE r TEXT; BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON public.department_stats FROM %I', r);
    END IF;
  END LOOP;
END $$;
