/**
 * CivicSetu Extension 03 — Department Dependencies & Hand-Off Loops Verification Suite
 *
 * Tests all 10 mandatory scenarios + DAG cycle detection + notification deduplication
 * directly against backend/services/workflowEngine.js using a transactional DB harness.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const wf = require('../services/workflowEngine');
const businessSla = require('../services/businessSla');

/**
 * Lightweight transactional PostgreSQL driver for deterministic local verification.
 * Supports real BEGIN / COMMIT / ROLLBACK snapshots so TEST 9 (Failed Transaction Rollback)
 * verifies true atomicity of multi-task workflow creation.
 */
function createMockDb() {
  const freshState = () => ({
    seq: { wf: 0, task: 0, dep: 0, ho: 0, ev: 0, notif: 0, audit: 0 },
    workflow_config: [{ id: 1, max_pair_ping_pong: 2, max_task_handoffs: 4, max_repeated_same_return: 2, updated_by: 'system', updated_at: new Date() }],
    policy_versions: [],
    policy_departments: [],
    office_holidays: [],
    users: [
      { id: 1, name: 'Test Citizen', role: 'citizen', staff_id: null },
      { id: 2, name: 'R. Gawande', role: 'officer', staff_id: 'AMC-FO-1001' },
      { id: 3, name: 'V. Deshpande', role: 'officer', staff_id: 'AMC-FO-1002' },
      { id: 4, name: 'M. Kale', role: 'officer', staff_id: 'AMC-FO-1003' },
      { id: 5, name: 'A. Bansod', role: 'officer', staff_id: 'AMC-FO-1004' },
      { id: 6, name: 'Municipal Commissioner', role: 'senior', staff_id: 'AMC-SO-2003' }
    ],
    tickets: [
      {
        id: 'CIV-2026-000101',
        hash: 'abc101',
        summary: 'Drainage leak damaged road and contaminated lane',
        department: 'Water Supply',
        officer: 'V. Deshpande',
        ward: 'Taroda',
        priority: 'High',
        status: 'Assigned',
        created_at: new Date('2026-12-28T04:30:00Z'), // Mon 10:00 AM IST
        due_at: new Date('2026-12-29T08:00:00Z'),
        timeline: [['Just now', 'Complaint created']],
        identity_protected: false
      },
      {
        id: 'CIV-2026-000102',
        hash: 'abc102',
        summary: 'Standard single-department streetlight issue',
        department: 'Electricity & Streetlights',
        officer: 'R. Gawande',
        ward: 'Cidco',
        priority: 'Medium',
        status: 'Assigned',
        created_at: new Date('2026-12-28T04:30:00Z'),
        due_at: new Date('2026-12-29T08:00:00Z'),
        timeline: [['Just now', 'Complaint created']],
        identity_protected: false
      },
      {
        id: 'CIV-2026-000103',
        hash: 'abc103',
        summary: 'Parallel water and sanitation emergency',
        department: 'Water Supply',
        officer: 'V. Deshpande',
        ward: 'Vazirabad',
        priority: 'Critical',
        status: 'Assigned',
        created_at: new Date('2026-12-28T04:30:00Z'),
        due_at: new Date('2026-12-28T08:30:00Z'),
        timeline: [['Just now', 'Complaint created']],
        identity_protected: false
      },
      {
        id: 'CIV-2026-000104',
        hash: 'abc104',
        summary: 'After-hours drainage & road complaint',
        department: 'Water Supply',
        officer: 'V. Deshpande',
        ward: 'Nanded',
        priority: 'High',
        status: 'Assigned',
        created_at: new Date('2026-12-27T18:30:00Z'), // Mon 00:00 AM IST
        due_at: new Date('2026-12-28T08:15:00Z'),
        timeline: [['Just now', 'Complaint created']],
        identity_protected: false
      },
      {
        id: 'CIV-2026-000105',
        hash: 'abc105',
        summary: 'Transaction rollback test complaint',
        department: 'Roads',
        officer: 'M. Kale',
        ward: 'Nanded',
        priority: 'Medium',
        status: 'Assigned',
        created_at: new Date('2026-12-28T04:30:00Z'),
        due_at: new Date('2026-12-29T08:00:00Z'),
        timeline: [['Just now', 'Complaint created']],
        identity_protected: false
      }
    ],
    complaint_workflows: [],
    department_tasks: [],
    task_dependencies: [],
    department_hand_offs: [],
    workflow_events: [],
    notifications: [],
    audit_log: []
  });

  let state = freshState();
  let snapshot = null;

  const clone = (obj) => JSON.parse(JSON.stringify(obj), (_k, v) => {
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(v)) return new Date(v);
    return v;
  });

  const db = {
    state: () => state,
    async tx(fn) {
      snapshot = clone(state);
      try {
        const res = await fn(db);
        snapshot = null;
        return res;
      } catch (err) {
        state = snapshot;
        snapshot = null;
        throw err;
      }
    },
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, ' ').trim();

      if (q.startsWith('SELECT pg_advisory_xact_lock')) return { rows: [] };
      if (q.includes('FROM public.audit_log ORDER BY id DESC LIMIT 1')) {
        const last = state.audit_log[state.audit_log.length - 1];
        return { rows: last ? [last] : [] };
      }
      if (q.startsWith('INSERT INTO public.audit_log')) {
        state.seq.audit++;
        state.audit_log.push({ id: state.seq.audit, ts: params[0], actor: params[1], action: params[2], target: params[3], hash: params[4] });
        return { rows: [] };
      }
      if (q.includes('FROM public.policy_versions WHERE is_active = TRUE')) return { rows: state.policy_versions.filter((v) => v.is_active) };
      if (q.includes('FROM public.office_holidays')) return { rows: state.office_holidays.filter((h) => h.is_active !== false) };
      if (q.includes('FROM public.workflow_config WHERE id = 1')) return { rows: state.workflow_config };

      // Users lookup
      if (q.includes("FROM public.users WHERE role = 'officer'")) {
        const [sid, nm] = params;
        const rows = state.users.filter((u) => u.role === 'officer' && ((sid && String(u.staff_id || '').toUpperCase() === String(sid).toUpperCase()) || (nm && u.name.toLowerCase() === String(nm).toLowerCase())));
        return { rows };
      }
      if (q.includes("FROM public.users WHERE role = 'senior'")) {
        return { rows: state.users.filter((u) => u.role === 'senior') };
      }

      // Tickets
      if (q.startsWith('SELECT * FROM public.tickets WHERE id = $1') || q.startsWith('SELECT timeline FROM public.tickets WHERE id = $1')) {
        const t = state.tickets.find((x) => x.id === params[0]);
        return { rows: t ? [t] : [] };
      }
      if (q.startsWith('UPDATE public.tickets SET timeline = $1::jsonb')) {
        const t = state.tickets.find((x) => x.id === params[1]);
        if (t) t.timeline = JSON.parse(params[0]);
        return { rows: t ? [t] : [] };
      }

      // Workflows
      if (q.startsWith('SELECT * FROM public.complaint_workflows WHERE idempotency_key = $1')) {
        return { rows: state.complaint_workflows.filter((w) => w.idempotency_key && w.idempotency_key === params[0]) };
      }
      if (q.startsWith('SELECT * FROM public.complaint_workflows WHERE ticket_id = $1')) {
        return { rows: state.complaint_workflows.filter((w) => w.ticket_id === params[0]) };
      }
      if (q.startsWith('SELECT * FROM public.complaint_workflows WHERE id = $1')) {
        return { rows: state.complaint_workflows.filter((w) => w.id === Number(params[0])) };
      }
      if (q.startsWith('INSERT INTO public.complaint_workflows')) {
        state.seq.wf++;
        const row = {
          id: state.seq.wf,
          ticket_id: params[0],
          title: params[1],
          status: 'ACTIVE',
          loop_detected: false,
          supervisor_review_required: false,
          supervisor_review_reason: null,
          created_by_user_id: params[2],
          created_by_name: params[3],
          idempotency_key: params[4],
          created_at: new Date(),
          updated_at: new Date(),
          completed_at: null
        };
        state.complaint_workflows.push(row);
        return { rows: [row] };
      }
      if (q.startsWith("UPDATE public.complaint_workflows SET status = 'COMPLETED'")) {
        const w = state.complaint_workflows.find((x) => x.id === Number(params[0]));
        if (w) { w.status = 'COMPLETED'; w.completed_at = new Date(); w.updated_at = new Date(); }
        return { rows: w ? [w] : [] };
      }
      if (q.startsWith("UPDATE public.complaint_workflows SET status = 'ESCALATED', loop_detected = TRUE")) {
        const w = state.complaint_workflows.find((x) => x.id === Number(params[1]));
        if (w) { w.status = 'ESCALATED'; w.loop_detected = true; w.supervisor_review_required = true; w.supervisor_review_reason = params[0]; w.updated_at = new Date(); }
        return { rows: w ? [w] : [] };
      }
      if (q.startsWith("UPDATE public.complaint_workflows SET status = 'ESCALATED', supervisor_review_required = TRUE")) {
        const w = state.complaint_workflows.find((x) => x.id === Number(params[1]));
        if (w) { w.status = 'ESCALATED'; w.supervisor_review_required = true; w.supervisor_review_reason = params[0]; w.updated_at = new Date(); }
        return { rows: w ? [w] : [] };
      }
      if (q.startsWith("UPDATE public.complaint_workflows SET status = 'ACTIVE'")) {
        const w = state.complaint_workflows.find((x) => x.id === Number(params[0]));
        if (w) { w.status = 'ACTIVE'; w.supervisor_review_required = false; w.updated_at = new Date(); }
        return { rows: w ? [w] : [] };
      }

      // Tasks
      if (q.startsWith('SELECT * FROM public.department_tasks WHERE idempotency_key = $1')) {
        return { rows: state.department_tasks.filter((t) => t.idempotency_key && t.idempotency_key === params[0]) };
      }
      if (q.startsWith('SELECT * FROM public.department_tasks WHERE workflow_id = $1')) {
        return { rows: state.department_tasks.filter((t) => t.workflow_id === Number(params[0])) };
      }
      if (q.startsWith('SELECT * FROM public.department_tasks WHERE id = $1')) {
        return { rows: state.department_tasks.filter((t) => t.id === Number(params[0])) };
      }
      if (q.startsWith("SELECT COUNT(*)::int AS cnt FROM public.department_tasks WHERE workflow_id = $1 AND status <> 'COMPLETED'")) {
        const cnt = state.department_tasks.filter((t) => t.workflow_id === Number(params[0]) && t.status !== 'COMPLETED').length;
        return { rows: [{ cnt }] };
      }
      if (q.includes('FROM public.complaint_workflows cw JOIN public.department_tasks dt ON dt.workflow_id = cw.id')) {
        const wfRow = state.complaint_workflows.find((w) => w.ticket_id === params[0]);
        if (!wfRow) return { rows: [] };
        return { rows: state.department_tasks.filter((t) => t.workflow_id === wfRow.id && t.status !== 'COMPLETED') };
      }
      if (q.startsWith('INSERT INTO public.department_tasks')) {
        // Simulate unique constraint failure on duplicate task_code or idempotency_key
        if (params[16] && state.department_tasks.some((t) => t.idempotency_key === params[16])) {
          const e = new Error('duplicate key value violates unique constraint');
          e.code = '23505';
          throw e;
        }
        state.seq.task++;
        const row = {
          id: state.seq.task,
          workflow_id: Number(params[0]),
          ticket_id: params[1],
          task_code: params[2],
          department_id: params[3],
          department_name: params[4],
          assigned_officer_id: params[5],
          assigned_officer_name: params[6],
          title: params[7],
          description: params[8],
          status: params[9],
          requires_verification: params[10],
          verification_status: params[11],
          sla_hours: Number(params[12]),
          sla_start_at: params[13],
          due_at: params[14],
          deadline_history: JSON.parse(params[15]),
          idempotency_key: params[16],
          return_count: 0,
          handoff_count: 0,
          supervisor_review_required: false,
          escalation_reason: null,
          completed_at: null,
          verified_by: null,
          verified_at: null,
          created_at: new Date(),
          updated_at: new Date()
        };
        state.department_tasks.push(row);
        return { rows: [row] };
      }
      if (q.startsWith('UPDATE public.department_tasks SET status = $1, sla_start_at = $2')) {
        const t = state.department_tasks.find((x) => x.id === Number(params[4]));
        if (t) {
          t.status = params[0]; t.sla_start_at = params[1]; t.due_at = params[2];
          t.deadline_history = JSON.parse(params[3]); t.updated_at = new Date();
        }
        return { rows: t ? [t] : [] };
      }
      if (q.startsWith("UPDATE public.department_tasks SET status = 'ASSIGNED'")) {
        const t = state.department_tasks.find((x) => x.id === Number(params[2]));
        if (t) { t.status = 'ASSIGNED'; t.assigned_officer_id = params[0]; t.assigned_officer_name = params[1]; t.updated_at = new Date(); }
        return { rows: t ? [t] : [] };
      }
      if (q.startsWith('UPDATE public.department_tasks SET status = $1, assigned_officer_id = COALESCE')) {
        const t = state.department_tasks.find((x) => x.id === Number(params[3]));
        if (t) { t.status = params[0]; t.assigned_officer_id = t.assigned_officer_id || params[1]; t.assigned_officer_name = t.assigned_officer_name || params[2]; t.updated_at = new Date(); }
        return { rows: t ? [t] : [] };
      }
      if (q.startsWith("UPDATE public.department_tasks SET status = 'COMPLETED', verification_status = CASE")) {
        const t = state.department_tasks.find((x) => x.id === Number(params[4]));
        if (t) {
          t.status = 'COMPLETED';
          t.verification_status = t.requires_verification ? 'VERIFIED' : 'NOT_REQUIRED';
          t.completed_at = params[1]; t.completion_note = params[2]; t.evidence_json = JSON.parse(params[3]); t.updated_at = new Date();
        }
        return { rows: t ? [t] : [] };
      }
      if (q.startsWith("UPDATE public.department_tasks SET status = 'ESCALATED', supervisor_review_required = TRUE")) {
        const t = state.department_tasks.find((x) => x.id === Number(params[1]));
        if (t) { t.status = 'ESCALATED'; t.supervisor_review_required = true; t.escalation_reason = params[0]; t.updated_at = new Date(); }
        return { rows: t ? [t] : [] };
      }
      if (q.startsWith('UPDATE public.department_tasks SET department_id = $1, department_name = $2')) {
        const t = state.department_tasks.find((x) => x.id === Number(params[7]));
        if (t) {
          t.department_id = params[0]; t.department_name = params[1];
          t.assigned_officer_id = params[2]; t.assigned_officer_name = params[3];
          t.status = params[4];
          if (params[5] === 'RETURN') t.return_count++;
          t.handoff_count++;
          if (params[5] === 'SUPERVISOR_OVERRIDE') t.supervisor_review_required = false;
          t.deadline_history = JSON.parse(params[6]);
          t.updated_at = new Date();
        }
        return { rows: t ? [t] : [] };
      }

      // Dependencies
      if (q.startsWith('SELECT * FROM public.task_dependencies WHERE workflow_id = $1')) {
        return { rows: state.task_dependencies.filter((d) => d.workflow_id === Number(params[0])) };
      }
      if (q.startsWith('SELECT dependent_task_id FROM public.task_dependencies WHERE workflow_id = $1 AND prerequisite_task_id = $2')) {
        return { rows: state.task_dependencies.filter((d) => d.workflow_id === Number(params[0]) && d.prerequisite_task_id === Number(params[1])) };
      }
      if (q.includes('FROM public.task_dependencies td JOIN public.department_tasks dt ON dt.id = td.prerequisite_task_id')) {
        const edges = state.task_dependencies.filter((d) => d.dependent_task_id === Number(params[0]));
        const unmet = edges
          .map((e) => state.department_tasks.find((t) => t.id === e.prerequisite_task_id))
          .filter((t) => t && t.status !== 'COMPLETED');
        return { rows: unmet };
      }
      if (q.startsWith('INSERT INTO public.task_dependencies')) {
        state.seq.dep++;
        const row = { id: state.seq.dep, workflow_id: Number(params[0]), prerequisite_task_id: Number(params[1]), dependent_task_id: Number(params[2]) };
        state.task_dependencies.push(row);
        return { rows: [row] };
      }

      // Hand-offs
      if (q.startsWith('SELECT * FROM public.department_hand_offs WHERE idempotency_key = $1')) {
        return { rows: state.department_hand_offs.filter((h) => h.idempotency_key && h.idempotency_key === params[0]) };
      }
      if (q.startsWith('SELECT * FROM public.department_hand_offs WHERE workflow_id = $1')) {
        return { rows: state.department_hand_offs.filter((h) => h.workflow_id === Number(params[0])) };
      }
      if (q.startsWith('SELECT * FROM public.department_hand_offs WHERE task_id = $1')) {
        return { rows: state.department_hand_offs.filter((h) => h.task_id === Number(params[0])) };
      }
      if (q.startsWith('INSERT INTO public.department_hand_offs')) {
        const isInitial = q.includes("'INITIAL_ASSIGN'");
        const isUnlock = q.includes("'DEPENDENCY_UNLOCK'");
        const isLoop = q.includes("'LOOP_BLOCKED'");
        let row;
        if (isInitial) {
          state.seq.ho++;
          row = { id: state.seq.ho, workflow_id: Number(params[0]), task_id: Number(params[1]), ticket_id: params[2], from_department_id: null, from_department_name: 'Workflow Coordinator', to_department_id: params[3], to_department_name: params[4], handoff_type: 'INITIAL_ASSIGN', reason: params[5], actor_user_id: params[6], actor_name: params[7], is_loop_flagged: false, idempotency_key: null, created_at: new Date() };
        } else if (isUnlock) {
          if (params[10] && state.department_hand_offs.some((h) => h.idempotency_key === params[10])) return { rows: [] };
          state.seq.ho++;
          row = { id: state.seq.ho, workflow_id: Number(params[0]), task_id: Number(params[1]), ticket_id: params[2], from_department_id: params[3], from_department_name: params[4], to_department_id: params[5], to_department_name: params[6], handoff_type: 'DEPENDENCY_UNLOCK', reason: params[7], actor_user_id: params[8], actor_name: params[9], is_loop_flagged: false, idempotency_key: params[10], created_at: new Date() };
        } else if (isLoop) {
          state.seq.ho++;
          row = { id: state.seq.ho, workflow_id: Number(params[0]), task_id: Number(params[1]), ticket_id: params[2], from_department_id: params[3], from_department_name: params[4], to_department_id: params[5], to_department_name: params[6], handoff_type: 'LOOP_BLOCKED', reason: params[7], actor_user_id: params[8], actor_name: params[9], is_loop_flagged: true, idempotency_key: params[10], created_at: new Date() };
        } else {
          state.seq.ho++;
          row = { id: state.seq.ho, workflow_id: Number(params[0]), task_id: Number(params[1]), ticket_id: params[2], from_department_id: params[3], from_department_name: params[4], to_department_id: params[5], to_department_name: params[6], handoff_type: params[7], reason: params[8], actor_user_id: params[9], actor_name: params[10], is_loop_flagged: false, idempotency_key: params[11], created_at: new Date() };
        }
        state.department_hand_offs.push(row);
        return { rows: [row] };
      }

      // Events
      if (q.startsWith('SELECT * FROM public.workflow_events WHERE workflow_id = $1')) {
        return { rows: state.workflow_events.filter((e) => e.workflow_id === Number(params[0])) };
      }
      if (q.startsWith('INSERT INTO public.workflow_events')) {
        state.seq.ev++;
        const row = { id: state.seq.ev, workflow_id: Number(params[0]), task_id: params[1], ticket_id: params[2], event_type: params[3], actor_name: params[4], details: params[5], metadata: JSON.parse(params[6]), created_at: new Date() };
        state.workflow_events.push(row);
        return { rows: [row] };
      }

      // Notifications (with dedupe_key ON CONFLICT DO NOTHING)
      if (q.startsWith('INSERT INTO public.notifications')) {
        const [uid, tid, msg, dk] = params;
        if (dk && state.notifications.some((n) => n.user_id === uid && n.dedupe_key === dk)) {
          return { rows: [] };
        }
        state.seq.notif++;
        const row = { id: state.seq.notif, user_id: uid, ticket_id: tid, message: msg, dedupe_key: dk, created_at: new Date() };
        state.notifications.push(row);
        return { rows: [row] };
      }

      throw new Error(`Unhandled SQL in mock DB: ${q}`);
    }
  };
  return db;
}

const SENIOR = { id: 6, name: 'Municipal Commissioner', role: 'senior', staff_id: 'AMC-SO-2003' };
const DRAINAGE_OFFICER = { id: 3, name: 'V. Deshpande', role: 'officer', staff_id: 'AMC-FO-1002' };
const ROAD_OFFICER = { id: 4, name: 'M. Kale', role: 'officer', staff_id: 'AMC-FO-1003' };
const SANITATION_OFFICER = { id: 5, name: 'A. Bansod', role: 'officer', staff_id: 'AMC-FO-1004' };
const ELEC_OFFICER = { id: 2, name: 'R. Gawande', role: 'officer', staff_id: 'AMC-FO-1001' };

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}: ${err.message}`);
  }
}

(async () => {
  console.log('\n=== Extension 03: Department Dependencies & Hand-Off Loops Verification Suite ===\n');
  const db = createMockDb();

  // Shared sequential workflow for Tests 1, 3, 4, 5, 6
  let seqWorkflow;
  const mon10am = new Date('2026-12-28T04:30:00Z'); // Mon 10:00 AM IST

  // TEST 3 & TEST 1: Blocked task rejected first, then Sequential workflow unlocks & completes
  await runTest('TEST 3: Blocked task rejects premature start before dependency finishes', async () => {
    const res = await db.tx((c) => wf.createWorkflow(c, {
      ticketId: 'CIV-2026-000101',
      title: 'Drainage leak + Road restoration',
      tasks: [
        { task_code: 'T1', department_id: 'D005', department_name: 'Drainage', title: 'Repair drainage pipe leak', sla_hours: 4 },
        { task_code: 'T2', department_id: 'D001', department_name: 'Roads', title: 'Restore damaged road surface', sla_hours: 4 }
      ],
      dependencies: [{ prerequisite_task_code: 'T1', dependent_task_code: 'T2' }],
      idempotencyKey: 'wf-seq-101',
      actor: SENIOR,
      nowDate: mon10am
    }));
    seqWorkflow = res.workflow;
    const t2 = seqWorkflow.tasks.find((t) => t.task_code === 'T2');
    assert.strictEqual(t2.status, 'BLOCKED', 'T2 must start BLOCKED');
    assert.strictEqual(t2.due_at, null, 'Blocked task SLA must stay paused until unlocked');

    let blockedErr = null;
    try {
      await db.tx((c) => wf.updateTaskProgress(c, t2.id, ROAD_OFFICER, { status: 'IN_PROGRESS' }));
    } catch (e) { blockedErr = e; }
    assert.ok(blockedErr && blockedErr.statusCode === 409, 'Starting a BLOCKED task must fail with 409');
    assert.ok(/blocked|prerequisite/i.test(blockedErr.message));
  });

  // TEST 6: Unauthorized cross-department access
  await runTest('TEST 6: Unauthorized officer cannot update another department\'s task (403)', async () => {
    const t1 = seqWorkflow.tasks.find((t) => t.task_code === 'T1'); // Drainage (V. Deshpande)
    let authErr = null;
    try {
      await db.tx((c) => wf.updateTaskProgress(c, t1.id, ELEC_OFFICER, { status: 'IN_PROGRESS' }));
    } catch (e) { authErr = e; }
    assert.ok(authErr && authErr.statusCode === 403, 'Cross-department update must be rejected with 403');
  });

  // TEST 1: Normal sequential workflow completes cleanly & preserves parent complaint age
  await runTest('TEST 1: Normal sequential workflow unlocks Road after Drainage finishes, then completes', async () => {
    const t1 = seqWorkflow.tasks.find((t) => t.task_code === 'T1');
    const t2 = seqWorkflow.tasks.find((t) => t.task_code === 'T2');
    const origCreatedAt = db.state().tickets[0].created_at.toISOString();
    const origDueAt = db.state().tickets[0].due_at.toISOString();

    // Parent cannot resolve while tasks incomplete
    const incompleteBefore = await wf.getIncompleteWorkflowTasks(db, 'CIV-2026-000101');
    assert.strictEqual(incompleteBefore.length, 2);

    // Drainage completes T1 -> T2 unlocks automatically
    const c1 = await db.tx((c) => wf.completeTask(c, t1.id, DRAINAGE_OFFICER, { note: 'Leak sealed and tested', nowDate: mon10am }));
    assert.strictEqual(c1.task.status, 'COMPLETED');
    assert.strictEqual(c1.unlockedTasks.length, 1);
    assert.strictEqual(c1.unlockedTasks[0].task_code, 'T2');
    assert.strictEqual(c1.workflowCompleted, false);

    // Road starts & completes T2 -> entire workflow completes!
    await db.tx((c) => wf.updateTaskProgress(c, t2.id, ROAD_OFFICER, { status: 'IN_PROGRESS' }));
    const c2 = await db.tx((c) => wf.completeTask(c, t2.id, ROAD_OFFICER, { note: 'Asphalt restored', nowDate: mon10am }));
    assert.strictEqual(c2.task.status, 'COMPLETED');
    assert.strictEqual(c2.workflowCompleted, true);

    const incompleteAfter = await wf.getIncompleteWorkflowTasks(db, 'CIV-2026-000101');
    assert.strictEqual(incompleteAfter.length, 0);
    // Parent complaint original creation & deadline preserved
    assert.strictEqual(db.state().tickets[0].created_at.toISOString(), origCreatedAt);
    assert.strictEqual(db.state().tickets[0].due_at.toISOString(), origDueAt);
  });

  // TEST 2: Parallel workflow waits until ALL independent tasks finish
  await runTest('TEST 2: Parallel workflow runs two departments concurrently & waits until both finish', async () => {
    const res = await db.tx((c) => wf.createWorkflow(c, {
      ticketId: 'CIV-2026-000103',
      title: 'Parallel Water & Sanitation response',
      tasks: [
        { task_code: 'P1', department_id: 'D002', department_name: 'Water Supply', title: 'Stop valve leak', sla_hours: 4 },
        { task_code: 'P2', department_id: 'D003', department_name: 'Sanitation', title: 'Disinfect lane', sla_hours: 4 }
      ],
      dependencies: [],
      idempotencyKey: 'wf-par-103',
      actor: SENIOR,
      nowDate: mon10am
    }));
    const p1 = res.workflow.tasks.find((t) => t.task_code === 'P1');
    const p2 = res.workflow.tasks.find((t) => t.task_code === 'P2');
    assert.strictEqual(p1.status, 'ASSIGNED');
    assert.strictEqual(p2.status, 'ASSIGNED');
    // Both parallel tasks share the same 4h wall-clock deadline (Mon 2:00 PM IST) — not double-counted!
    assert.strictEqual(new Date(p1.due_at).toISOString(), new Date(p2.due_at).toISOString());

    const done1 = await db.tx((c) => wf.completeTask(c, p1.id, DRAINAGE_OFFICER, { note: 'Valve repaired', nowDate: mon10am }));
    assert.strictEqual(done1.workflowCompleted, false, 'Workflow must wait for P2');

    const done2 = await db.tx((c) => wf.completeTask(c, p2.id, SANITATION_OFFICER, { note: 'Area disinfected', nowDate: mon10am }));
    assert.strictEqual(done2.workflowCompleted, true, 'Workflow completes once all parallel tasks finish');
  });

  // TEST 4 & TEST 5: Legitimate return allowed, repeated A->B->A->B loop stopped & escalated
  let loopTaskId;
  await runTest('TEST 4: Legitimate single task return with valid reason is allowed and preserved', async () => {
    const res = await db.tx((c) => wf.createWorkflow(c, {
      ticketId: 'CIV-2026-000104',
      title: 'After-hours Drainage + Road coordination',
      tasks: [
        { task_code: 'L1', department_id: 'D005', department_name: 'Drainage', title: 'Inspect junction seepage', sla_hours: 4 }
      ],
      dependencies: [],
      idempotencyKey: 'wf-loop-104',
      actor: SENIOR,
      nowDate: new Date('2026-12-27T18:30:00Z') // Monday 00:00 AM IST (after hours!)
    }));
    loopTaskId = res.workflow.tasks[0].id;

    // Transfer 1: Drainage -> Roads
    const tr1 = await db.tx((c) => wf.returnOrTransferTask(c, loopTaskId, DRAINAGE_OFFICER, {
      targetDepartmentId: 'D001', targetDepartmentName: 'Roads',
      reason: 'Road sub-base inspection needed for surface crack',
      handoffType: 'TRANSFER', idempotencyKey: 'ho-1'
    }));
    assert.strictEqual(tr1.loopDetected, false);
    assert.strictEqual(tr1.task.department_id, 'D001');

    // Transfer 2 (Legitimate Return): Roads -> Drainage (1st return with valid clarification)
    const tr2 = await db.tx((c) => wf.returnOrTransferTask(c, loopTaskId, ROAD_OFFICER, {
      targetDepartmentId: 'D005', targetDepartmentName: 'Drainage',
      reason: 'Pipe joint still leaking under asphalt; please re-seal first',
      handoffType: 'RETURN', idempotencyKey: 'ho-2'
    }));
    assert.strictEqual(tr2.loopDetected, false, 'Single legitimate return must be allowed');
    assert.strictEqual(tr2.task.department_id, 'D005');
    assert.strictEqual(tr2.task.return_count, 1);
  });

  await runTest('TEST 5: Repeated hand-off loop (Drainage->Roads->Drainage->Roads) is detected & escalated', async () => {
    // Transfer 3: Drainage tries to bounce back to Roads again -> LOOP DETECTED!
    const tr3 = await db.tx((c) => wf.returnOrTransferTask(c, loopTaskId, DRAINAGE_OFFICER, {
      targetDepartmentId: 'D001', targetDepartmentName: 'Roads',
      reason: 'Not drainage issue, sending back to Roads again',
      handoffType: 'RETURN', idempotencyKey: 'ho-3'
    }));
    assert.strictEqual(tr3.loopDetected, true, 'Loop must be detected on repeated pair ping-pong');
    assert.strictEqual(tr3.task.status, 'ESCALATED');
    assert.strictEqual(tr3.task.supervisor_review_required, true);
    // Task was NOT reassigned to Roads (automatic reassignment stopped)
    assert.strictEqual(tr3.task.department_id, 'D005');
    // Supervisor received loop alert notification
    const supNotifs = db.state().notifications.filter((n) => n.user_id === SENIOR.id && /Loop Alert/i.test(n.message));
    assert.ok(supNotifs.length >= 1, 'Senior supervisor must be notified of loop');
  });

  // TEST 7: Duplicate / idempotent request creates zero duplicate workflows or hand-offs
  await runTest('TEST 7: Duplicate workflow creation & hand-off requests are idempotent (zero duplicates)', async () => {
    const wfCountBefore = db.state().complaint_workflows.length;
    const taskCountBefore = db.state().department_tasks.length;
    const dupWf = await db.tx((c) => wf.createWorkflow(c, {
      ticketId: 'CIV-2026-000101',
      title: 'Duplicate retry',
      tasks: [{ task_code: 'T1', department_id: 'D005', department_name: 'Drainage', title: 'Dup', sla_hours: 4 }],
      dependencies: [],
      idempotencyKey: 'wf-seq-101',
      actor: SENIOR
    }));
    assert.strictEqual(dupWf.idempotent, true);
    assert.strictEqual(db.state().complaint_workflows.length, wfCountBefore);
    assert.strictEqual(db.state().department_tasks.length, taskCountBefore);

    const hoCountBefore = db.state().department_hand_offs.length;
    const dupHo = await db.tx((c) => wf.returnOrTransferTask(c, loopTaskId, DRAINAGE_OFFICER, {
      targetDepartmentId: 'D001', targetDepartmentName: 'Roads',
      reason: 'Duplicate retry', idempotencyKey: 'ho-3'
    }));
    assert.strictEqual(dupHo.idempotent, true);
    assert.strictEqual(db.state().department_hand_offs.length, hoCountBefore);
  });

  // TEST 8: After-hours task uses Business-Hours SLA (Mon 00:00 AM IST + 4h -> Mon 1:45 PM IST)
  await runTest('TEST 8: Task created outside office hours uses Business-Hours SLA (Mon 00:00 -> Mon 1:45 PM IST)', async () => {
    const task = db.state().department_tasks.find((t) => t.id === loopTaskId);
    const dueIst = businessSla.toIstParts(task.due_at);
    assert.strictEqual(dueIst.dateKey, '2026-12-28');
    assert.strictEqual(dueIst.hour, 13);
    assert.strictEqual(dueIst.minute, 45);
  });

  // TEST 9: Failed transaction (dependency cycle or invalid task halfway) rolls back completely
  await runTest('TEST 9: Failed multi-task workflow creation (cycle / invalid task) rolls back atomically', async () => {
    const wfBefore = db.state().complaint_workflows.length;
    const tasksBefore = db.state().department_tasks.length;

    // A. Dependency cycle A -> B -> A rejected before activation
    let cycleErr = null;
    try {
      await db.tx((c) => wf.createWorkflow(c, {
        ticketId: 'CIV-2026-000105',
        title: 'Cyclic workflow',
        tasks: [
          { task_code: 'A', department_id: 'D005', department_name: 'Drainage', title: 'Task A', sla_hours: 4 },
          { task_code: 'B', department_id: 'D001', department_name: 'Roads', title: 'Task B', sla_hours: 4 }
        ],
        dependencies: [
          { prerequisite_task_code: 'A', dependent_task_code: 'B' },
          { prerequisite_task_code: 'B', dependent_task_code: 'A' }
        ],
        actor: SENIOR
      }));
    } catch (e) { cycleErr = e; }
    assert.ok(cycleErr && cycleErr.statusCode === 400 && /cycle/i.test(cycleErr.message));
    assert.strictEqual(db.state().complaint_workflows.length, wfBefore);
    assert.strictEqual(db.state().department_tasks.length, tasksBefore);

    // B. Mid-transaction failure (duplicate task idempotency_key on 2nd task) rolls back 1st task & workflow header
    let midErr = null;
    try {
      await db.tx((c) => wf.createWorkflow(c, {
        ticketId: 'CIV-2026-000105',
        title: 'Half-failing workflow',
        tasks: [
          { task_code: 'X1', department_id: 'D005', department_name: 'Drainage', title: 'First task', sla_hours: 4, idempotency_key: 'dup-task-key' },
          { task_code: 'X2', department_id: 'D001', department_name: 'Roads', title: 'Second task fails', sla_hours: 4, idempotency_key: 'dup-task-key' }
        ],
        dependencies: [],
        actor: SENIOR
      }));
    } catch (e) { midErr = e; }
    assert.ok(midErr, 'Duplicate task insert must throw inside transaction');
    assert.strictEqual(db.state().complaint_workflows.length, wfBefore, 'Workflow header must be rolled back');
    assert.strictEqual(db.state().department_tasks.length, tasksBefore, 'First task must be rolled back');
  });

  // TEST 10: Existing single-department complaint preserved & migration 012 strictly additive
  await runTest('TEST 10: Existing complaints without workflows remain unaffected & migration 012 has zero DROP TABLE', async () => {
    const incomplete = await wf.getIncompleteWorkflowTasks(db, 'CIV-2026-000102');
    assert.strictEqual(incomplete.length, 0, 'Existing single-department ticket has zero workflow blockers');

    // Notification deduplication check
    const nBefore = db.state().notifications.length;
    await wf.notifyUsers(db, { userIds: [SENIOR.id], ticketId: 'CIV-2026-000102', message: 'Test alert', dedupeKey: 'dedupe-test-1' });
    await wf.notifyUsers(db, { userIds: [SENIOR.id], ticketId: 'CIV-2026-000102', message: 'Test alert', dedupeKey: 'dedupe-test-1' });
    assert.strictEqual(db.state().notifications.length, nBefore + 1, 'Duplicate notification for same event must be ignored');

    const mig = fs.readFileSync(path.join(__dirname, '../../database/migrations/012_department_dependencies.sql'), 'utf8');
    assert.ok(!/DROP\s+TABLE/i.test(mig), 'Migration 012 must be strictly additive (zero DROP TABLE)');
  });

  console.log(`\nExtension 03 Workflow Summary: ${passed} passed, ${failed} failed.\n`);
  process.exit(failed > 0 ? 1 : 0);
})();
