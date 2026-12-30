/**
 * CivicSetu — Extension 03: Department Dependencies & Hand-Off Loops API Routes
 * All endpoints enforce backend RBAC, server-side validation, transactions, and idempotency.
 */

const wf = require('../services/workflowEngine');
const businessSla = require('../services/businessSla');
const sec = require('../security');

function attachWorkflowRoutes(app, pool, { auth, gateway, tx, changed, audit, handleDbError }) {
  // Admin gateway for senior-only workflow configuration mutations
  app.use('/api/workflows/config', (req, res, next) => (req.method === 'GET' ? next() : gateway(req, res, next)));

  // 1. Read configurable loop-detection thresholds (Senior)
  app.get('/api/workflows/config', auth('senior'), async (_req, res) => {
    try {
      const config = await wf.loadLoopConfig(pool);
      return res.json({ ok: true, config });
    } catch (err) {
      return handleDbError(res, err, 'Could not load workflow loop-detection configuration.');
    }
  });

  // 2. Update configurable loop-detection thresholds (Senior)
  app.put('/api/workflows/config', auth('senior'), async (req, res) => {
    const b = req.body || {};
    const maxPair = Number(b.max_pair_ping_pong);
    const maxTotal = Number(b.max_task_handoffs);
    const maxSame = Number(b.max_repeated_same_return);
    if (!Number.isInteger(maxPair) || maxPair < 1 || maxPair > 10) {
      return res.status(400).json({ ok: false, error: 'max_pair_ping_pong must be an integer between 1 and 10.' });
    }
    if (!Number.isInteger(maxTotal) || maxTotal < 2 || maxTotal > 20) {
      return res.status(400).json({ ok: false, error: 'max_task_handoffs must be an integer between 2 and 20.' });
    }
    if (!Number.isInteger(maxSame) || maxSame < 1 || maxSame > 10) {
      return res.status(400).json({ ok: false, error: 'max_repeated_same_return must be an integer between 1 and 10.' });
    }
    try {
      const config = await tx(async (db) => {
        const r = await db.query(
          `UPDATE public.workflow_config
           SET max_pair_ping_pong = $1, max_task_handoffs = $2, max_repeated_same_return = $3,
               updated_by = $4, updated_at = NOW()
           WHERE id = 1 RETURNING *`,
          [maxPair, maxTotal, maxSame, req.user.name]
        );
        return r.rows[0];
      });
      audit(`user:${req.user.id}`, 'WORKFLOW_CONFIG_UPDATED', `pair=${maxPair},total=${maxTotal},same=${maxSame}`);
      return res.json({ ok: true, config });
    } catch (err) {
      return handleDbError(res, err, 'Could not update loop-detection configuration.');
    }
  });

  // 3. Create a multi-department workflow atomically (Senior / Commissioner)
  app.post('/api/workflows', auth('senior'), async (req, res) => {
    const b = req.body || {};
    const ticketId = sec.text(b.ticket_id || b.ticketId, 60);
    if (!ticketId) return res.status(400).json({ ok: false, error: 'ticket_id is required.' });
    const idempotencyKey = sec.text(req.get('x-idempotency-key') || b.idempotency_key || b.idempotencyKey || '', 120) || null;
    const nowDate = b.simulated_now && process.env.NODE_ENV !== 'production' ? new Date(b.simulated_now) : new Date();

    try {
      const result = await tx((db) => wf.createWorkflow(db, {
        ticketId,
        title: b.title,
        tasks: b.tasks,
        dependencies: b.dependencies,
        idempotencyKey,
        actor: req.user,
        nowDate: Number.isNaN(nowDate.getTime()) ? new Date() : nowDate
      }));
      changed();
      return res.status(result.idempotent ? 200 : 201).json({
        ok: true,
        idempotent: result.idempotent,
        workflow: result.workflow
      });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ ok: false, error: err.message });
      return handleDbError(res, err, 'Could not create multi-department workflow.');
    }
  });

  // 4. List all multi-department workflows (Commissioner & Officer dashboards)
  app.get('/api/workflows', auth(), async (req, res) => {
    if (req.user.role === 'citizen') {
      return res.status(403).json({ ok: false, error: 'Citizens can view workflow details only for their own complaints.' });
    }
    try {
      const rows = (await pool.query(
        `SELECT cw.*, t.summary AS ticket_summary, t.ward AS ticket_ward, t.priority AS ticket_priority,
                t.status AS ticket_status, t.due_at AS ticket_due_at, t.identity_protected
         FROM public.complaint_workflows cw
         JOIN public.tickets t ON t.id = cw.ticket_id
         ORDER BY cw.supervisor_review_required DESC, cw.updated_at DESC
         LIMIT 100`
      )).rows;

      const workflows = [];
      for (const r of rows) {
        const full = await wf.getWorkflowById(pool, r.id);
        if (!full) continue;
        workflows.push({
          ...full,
          ticket_summary: r.ticket_summary,
          ticket_ward: r.ticket_ward,
          ticket_priority: r.ticket_priority,
          ticket_status: r.ticket_status,
          ticket_due_at: r.ticket_due_at,
          ticket_due_at_ist: r.ticket_due_at ? businessSla.formatIst(r.ticket_due_at) : null,
          identity_protected: Boolean(r.identity_protected)
        });
      }

      const summary = {
        total: workflows.length,
        active: workflows.filter((w) => w.status === 'ACTIVE').length,
        completed: workflows.filter((w) => w.status === 'COMPLETED').length,
        supervisorReview: workflows.filter((w) => w.supervisor_review_required).length,
        loopsDetected: workflows.filter((w) => w.loop_detected).length,
        blockedTasks: workflows.reduce((acc, w) => acc + (w.progress?.blocked || 0), 0)
      };

      return res.json({ ok: true, summary, workflows });
    } catch (err) {
      return handleDbError(res, err, 'Could not load department workflows.');
    }
  });

  // 5. View workflow for a specific complaint (PII-safe for citizens & other departments)
  app.get('/api/workflows/ticket/:ticketId', auth(), async (req, res) => {
    const ticketId = sec.text(req.params.ticketId, 60);
    try {
      const t = (await pool.query('SELECT id, reporter_user_id, summary, ward, status, due_at, identity_protected FROM public.tickets WHERE id = $1', [ticketId])).rows[0];
      if (!t) return res.status(404).json({ ok: false, error: 'Complaint not found.' });
      if (req.user.role === 'citizen' && t.reporter_user_id !== req.user.id) {
        return res.status(403).json({ ok: false, error: 'You can only view workflow details for your own complaint.' });
      }

      const workflow = await wf.getWorkflowByTicketId(pool, ticketId);
      if (!workflow) {
        return res.json({ ok: true, hasWorkflow: false, workflow: null });
      }

      // Citizens receive clean progress & hand-off timeline without internal supervisor escalation metadata
      if (req.user.role === 'citizen') {
        return res.json({
          ok: true,
          hasWorkflow: true,
          workflow: {
            id: workflow.id,
            ticket_id: workflow.ticket_id,
            title: workflow.title,
            status: workflow.status,
            progress: workflow.progress,
            tasks: workflow.tasks.map((tk) => ({
              id: tk.id,
              task_code: tk.task_code,
              department_name: tk.department_name,
              title: tk.title,
              status: tk.status,
              due_at: tk.due_at,
              due_at_ist: tk.due_at_ist,
              completed_at: tk.completed_at,
              unmet_prerequisites: tk.unmet_prerequisites
            })),
            handoffs: workflow.handoffs.map((h) => ({
              id: h.id,
              from_department_name: h.from_department_name,
              to_department_name: h.to_department_name,
              handoff_type: h.handoff_type,
              created_at: h.created_at
            }))
          }
        });
      }

      return res.json({ ok: true, hasWorkflow: true, workflow });
    } catch (err) {
      return handleDbError(res, err, 'Could not load complaint workflow.');
    }
  });

  // 6. Add a department task to an existing workflow (Senior)
  app.post('/api/workflows/:workflowId/tasks', auth('senior'), async (req, res) => {
    const workflowId = Number(req.params.workflowId);
    if (!Number.isInteger(workflowId) || workflowId < 1) return res.status(400).json({ ok: false, error: 'Invalid workflowId.' });
    const b = req.body || {};
    const idempotencyKey = sec.text(req.get('x-idempotency-key') || b.idempotency_key || '', 120) || null;
    try {
      const result = await tx((db) => wf.addTaskToWorkflow(db, workflowId, { ...b, idempotency_key: idempotencyKey }, req.user));
      changed();
      return res.status(result.idempotent ? 200 : 201).json({ ok: true, idempotent: result.idempotent, task: result.task });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ ok: false, error: err.message });
      return handleDbError(res, err, 'Could not add task to workflow.');
    }
  });

  // 7. Add a dependency edge between two tasks (Senior — rejects cycles)
  app.post('/api/workflows/:workflowId/dependencies', auth('senior'), async (req, res) => {
    const workflowId = Number(req.params.workflowId);
    const preId = Number(req.body?.prerequisite_task_id);
    const depId = Number(req.body?.dependent_task_id);
    if (!Number.isInteger(workflowId) || !Number.isInteger(preId) || !Number.isInteger(depId)) {
      return res.status(400).json({ ok: false, error: 'Valid workflowId, prerequisite_task_id, and dependent_task_id are required.' });
    }
    try {
      const workflow = await tx((db) => wf.addDependency(db, workflowId, preId, depId, req.user));
      changed();
      return res.status(201).json({ ok: true, workflow });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ ok: false, error: err.message });
      return handleDbError(res, err, 'Could not add task dependency.');
    }
  });

  // 8. Escalate a stuck workflow to supervisor (Officer or Senior)
  app.post('/api/workflows/:workflowId/escalate', auth(), async (req, res) => {
    if (req.user.role === 'citizen') return res.status(403).json({ ok: false, error: 'Only municipal staff can escalate workflows.' });
    const workflowId = Number(req.params.workflowId);
    if (!Number.isInteger(workflowId) || workflowId < 1) return res.status(400).json({ ok: false, error: 'Invalid workflowId.' });
    try {
      const workflow = await tx((db) => wf.escalateWorkflow(db, workflowId, req.user, req.body?.reason));
      changed();
      return res.json({ ok: true, workflow });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ ok: false, error: err.message });
      return handleDbError(res, err, 'Could not escalate workflow.');
    }
  });

  // 9. View department-specific tasks for logged-in officer (or all tasks for senior)
  app.get('/api/tasks/my-department', auth(), async (req, res) => {
    if (req.user.role === 'citizen') return res.status(403).json({ ok: false, error: 'Staff access required.' });
    try {
      const holidays = await businessSla.loadHolidaysFromDb(pool);
      const allTasks = (await pool.query(
        `SELECT dt.*, cw.title AS workflow_title, cw.status AS workflow_status,
                t.summary AS ticket_summary, t.ward AS ticket_ward, t.priority AS ticket_priority,
                t.identity_protected
         FROM public.department_tasks dt
         JOIN public.complaint_workflows cw ON cw.id = dt.workflow_id
         JOIN public.tickets t ON t.id = dt.ticket_id
         ORDER BY dt.supervisor_review_required DESC, dt.due_at ASC NULLS LAST, dt.id DESC
         LIMIT 150`
      )).rows;

      const visible = req.user.role === 'senior'
        ? allTasks
        : allTasks.filter((tk) => wf.canUserActOnTask(req.user, tk));

      const taskIds = visible.map((t) => Number(t.id));
      const depsMap = new Map();
      const handoffMap = new Map();
      if (taskIds.length) {
        const [depsRes, hoRes] = await Promise.all([
          pool.query(
            `SELECT td.dependent_task_id, dt.id AS prereq_id, dt.task_code, dt.department_name, dt.status
             FROM public.task_dependencies td
             JOIN public.department_tasks dt ON dt.id = td.prerequisite_task_id
             WHERE td.dependent_task_id = ANY($1::bigint[])`,
            [taskIds]
          ),
          pool.query(
            `SELECT * FROM public.department_hand_offs
             WHERE task_id = ANY($1::bigint[])
             ORDER BY created_at DESC, id DESC`,
            [taskIds]
          )
        ]);
        for (const d of depsRes.rows) {
          const k = Number(d.dependent_task_id);
          if (!depsMap.has(k)) depsMap.set(k, []);
          depsMap.get(k).push(d);
        }
        for (const h of hoRes.rows) {
          const k = Number(h.task_id);
          if (!handoffMap.has(k)) handoffMap.set(k, []);
          handoffMap.get(k).push(h);
        }
      }

      const now = new Date();
      const enriched = visible.map((t) => ({
        ...t,
        id: Number(t.id),
        workflow_id: Number(t.workflow_id),
        sla_hours: Number(t.sla_hours),
        due_at_ist: t.due_at ? businessSla.formatIst(t.due_at) : null,
        remaining_business_sec: t.due_at ? businessSla.getRemainingBusinessSeconds(now, new Date(t.due_at), holidays) : null,
        prerequisites: depsMap.get(Number(t.id)) || [],
        recent_handoffs: (handoffMap.get(Number(t.id)) || []).slice(0, 5)
      }));

      return res.json({ ok: true, tasks: enriched });
    } catch (err) {
      return handleDbError(res, err, 'Could not load department tasks.');
    }
  });

  // 10. Accept a hand-off / assigned task
  app.post('/api/tasks/:taskId/accept', auth(), async (req, res) => {
    const taskId = Number(req.params.taskId);
    if (!Number.isInteger(taskId) || taskId < 1) return res.status(400).json({ ok: false, error: 'Invalid taskId.' });
    try {
      const task = await tx((db) => wf.acceptTask(db, taskId, req.user));
      changed();
      return res.json({ ok: true, task });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ ok: false, error: err.message });
      return handleDbError(res, err, 'Could not accept task.');
    }
  });

  // 11. Update task progress (start work)
  app.post('/api/tasks/:taskId/progress', auth(), async (req, res) => {
    const taskId = Number(req.params.taskId);
    if (!Number.isInteger(taskId) || taskId < 1) return res.status(400).json({ ok: false, error: 'Invalid taskId.' });
    try {
      const task = await tx((db) => wf.updateTaskProgress(db, taskId, req.user, {
        status: req.body?.status,
        note: req.body?.note
      }));
      changed();
      return res.json({ ok: true, task });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ ok: false, error: err.message });
      return handleDbError(res, err, 'Could not update task progress.');
    }
  });

  // 12. Return or transfer a task with mandatory reason (runs loop detection!)
  app.post('/api/tasks/:taskId/return', auth(), async (req, res) => {
    const taskId = Number(req.params.taskId);
    if (!Number.isInteger(taskId) || taskId < 1) return res.status(400).json({ ok: false, error: 'Invalid taskId.' });
    const b = req.body || {};
    const idempotencyKey = sec.text(req.get('x-idempotency-key') || b.idempotency_key || b.idempotencyKey || '', 120) || null;
    try {
      const result = await tx((db) => wf.returnOrTransferTask(db, taskId, req.user, {
        targetDepartmentId: b.target_department_id || b.targetDepartmentId,
        targetDepartmentName: b.target_department_name || b.targetDepartmentName,
        reason: b.reason,
        handoffType: b.handoff_type || 'RETURN',
        idempotencyKey
      }));
      changed();
      return res.json({
        ok: true,
        idempotent: result.idempotent,
        loopDetected: result.loopDetected,
        loopType: result.loopType || null,
        message: result.message || 'Task hand-off recorded.',
        task: result.task,
        handoff: result.handoff
      });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ ok: false, error: err.message });
      return handleDbError(res, err, 'Could not process task return/transfer.');
    }
  });

  // 13. Submit task completion (unlocks dependent tasks when no supervisor verification required)
  app.post('/api/tasks/:taskId/complete', auth(), async (req, res) => {
    const taskId = Number(req.params.taskId);
    if (!Number.isInteger(taskId) || taskId < 1) return res.status(400).json({ ok: false, error: 'Invalid taskId.' });
    const b = req.body || {};
    try {
      const result = await tx((db) => wf.completeTask(db, taskId, req.user, {
        note: b.note,
        evidence: b.evidence
      }));
      changed();
      return res.json({
        ok: true,
        ...result
      });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ ok: false, error: err.message });
      return handleDbError(res, err, 'Could not submit task completion.');
    }
  });

  // 14. Verify or reject a PENDING_VERIFICATION task (Senior / Supervisor)
  app.post('/api/tasks/:taskId/verify', auth('senior'), async (req, res) => {
    const taskId = Number(req.params.taskId);
    if (!Number.isInteger(taskId) || taskId < 1) return res.status(400).json({ ok: false, error: 'Invalid taskId.' });
    const b = req.body || {};
    try {
      const result = await tx((db) => wf.verifyTaskCompletion(db, taskId, req.user, {
        approved: b.approved !== false,
        note: b.note
      }));
      changed();
      return res.json({ ok: true, ...result });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ ok: false, error: err.message });
      return handleDbError(res, err, 'Could not verify task completion.');
    }
  });
}

module.exports = { attachWorkflowRoutes };
