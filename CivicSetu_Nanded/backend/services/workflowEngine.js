/**
 * CivicSetu — Extension 03: Department Dependencies & Hand-Off Loop Engine
 *
 * Responsibilities:
 *  1. DAG dependency cycle detection (Kahn's topological sort) BEFORE activation.
 *  2. Atomic multi-department workflow creation (rolls back completely on any error).
 *  3. Task status state machine with strict dependency gating (BLOCKED cannot start).
 *  4. Automatic downstream unlock + hand-off + notification when prerequisites finish.
 *  5. Configurable circular hand-off loop detection separating legitimate returns from loops.
 *  6. Business-hours SLA integration (Asia/Kolkata Mon-Sat 9:45 AM - 6:15 PM IST)
 *     without resetting parent complaint age or double-counting parallel work.
 *  7. Deduplicated notifications into public.notifications.
 */

const businessSla = require('./businessSla');
const sec = require('../security');
const run = require('../platform');

const TASK_STATUSES = new Set([
  'BLOCKED',
  'READY',
  'ASSIGNED',
  'IN_PROGRESS',
  'WAITING_FOR_DEPENDENCY',
  'PENDING_VERIFICATION',
  'COMPLETED',
  'REJECTED',
  'ESCALATED'
]);

const DEFAULT_LOOP_CONFIG = {
  max_pair_ping_pong: 2,
  max_task_handoffs: 4,
  max_repeated_same_return: 2
};

// Map existing CivicSetu officers (from backend/security.js) to their departments
const OFFICER_DEPARTMENTS = {
  'AMC-FO-1001': ['Electricity & Streetlights', 'Electricity', 'Streetlights', 'D004'],
  'AMC-FO-1002': ['Water Supply', 'Drainage', 'Drainage & Sewerage', 'D002', 'D005'],
  'AMC-FO-1003': ['Roads', 'Roads & Infrastructure', 'Public Works', 'Road Inspection Cell', 'D001', 'D021'],
  'AMC-FO-1004': ['Sanitation', 'Sanitation & Waste', 'Solid Waste', 'D003']
};

function norm(v) {
  return String(v || '').trim().toLowerCase();
}

/**
 * Resolve department metadata from active policy_departments (if available) or standard directory.
 */
async function resolveDepartment(db, deptInput, deptNameInput = '') {
  const rawId = String(deptInput || '').trim();
  const rawName = String(deptNameInput || '').trim();
  if (!rawId && !rawName) return null;

  // Check active policy_departments first (Extension 01 integration)
  const activeVer = await db.query('SELECT id FROM public.policy_versions WHERE is_active = TRUE LIMIT 1');
  if (activeVer.rows.length) {
    const vid = activeVer.rows[0].id;
    const found = await db.query(
      `SELECT department_id, department_name FROM public.policy_departments
       WHERE version_id = $1 AND (LOWER(department_id) = LOWER($2) OR LOWER(department_name) = LOWER($3))
       LIMIT 1`,
      [vid, rawId || rawName, rawName || rawId]
    );
    if (found.rows.length) {
      return {
        department_id: found.rows[0].department_id,
        department_name: found.rows[0].department_name
      };
    }
  }

  return {
    department_id: rawId || rawName.toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 32),
    department_name: rawName || rawId
  };
}

/**
 * Resolve officer ID and name using existing CivicSetu staff directory (backend/security.js).
 */
function resolveOfficer(officerIdInput, officerNameInput, departmentName, departmentId) {
  const staffId = String(officerIdInput || '').trim().toUpperCase();
  if (staffId && sec.STAFF[staffId]) {
    return { officer_id: staffId, officer_name: sec.STAFF[staffId].name };
  }

  const nameIn = String(officerNameInput || '').trim();
  if (nameIn) {
    const matchEntry = Object.entries(sec.STAFF).find(([, s]) => norm(s.name) === norm(nameIn));
    if (matchEntry) return { officer_id: matchEntry[0], officer_name: matchEntry[1].name };
    return { officer_id: staffId || null, officer_name: sec.text(nameIn, 80) };
  }

  // Fallback to existing OFFICER_FOR mapping if department matches
  const directOfficerName = sec.OFFICER_FOR[departmentName];
  if (directOfficerName) {
    const matchEntry = Object.entries(sec.STAFF).find(([, s]) => s.name === directOfficerName);
    if (matchEntry) return { officer_id: matchEntry[0], officer_name: matchEntry[1].name };
  }

  for (const [sid, depts] of Object.entries(OFFICER_DEPARTMENTS)) {
    if (depts.some((d) => norm(d) === norm(departmentName) || norm(d) === norm(departmentId))) {
      return { officer_id: sid, officer_name: sec.STAFF[sid].name };
    }
  }

  return { officer_id: null, officer_name: null };
}

/**
 * Strict backend authorization check:
 * - Senior officers (Commissioner / Deputy / Exec Eng) can manage/supervise any task.
 * - Field officers can ONLY act on tasks assigned to them or belonging to their department.
 */
function canUserActOnTask(user, task) {
  if (!user) return false;
  if (user.role === 'senior') return true;
  if (user.role !== 'officer') return false;

  const userStaffId = String(user.staff_id || '').trim().toUpperCase();
  const taskOfficerId = String(task.assigned_officer_id || '').trim().toUpperCase();
  if (taskOfficerId && userStaffId && taskOfficerId === userStaffId) return true;
  if (task.assigned_officer_name && user.name && norm(task.assigned_officer_name) === norm(user.name)) return true;

  // If task has no specific officer assigned yet, check department ownership
  if (!taskOfficerId && !task.assigned_officer_name && userStaffId && OFFICER_DEPARTMENTS[userStaffId]) {
    const owned = OFFICER_DEPARTMENTS[userStaffId].map(norm);
    return owned.includes(norm(task.department_id)) || owned.includes(norm(task.department_name));
  }
  return false;
}

/**
 * Kahn's algorithm DAG cycle detector.
 * @param {string[]} nodeIds - All task codes/IDs in the workflow
 * @param {{from: string, to: string}[]} edges - Directed prerequisite -> dependent edges
 * @returns {{ hasCycle: boolean, error?: string, cycleNodes?: string[] }}
 */
function detectDependencyCycle(nodeIds, edges) {
  const nodeSet = new Set(nodeIds.map(String));
  const inDegree = new Map();
  const adj = new Map();
  for (const id of nodeSet) {
    inDegree.set(id, 0);
    adj.set(id, []);
  }

  for (const e of edges || []) {
    const from = String(e.from);
    const to = String(e.to);
    if (!nodeSet.has(from) || !nodeSet.has(to)) {
      return { hasCycle: true, error: `Dependency references unknown task (${from} -> ${to}).`, cycleNodes: [from, to] };
    }
    if (from === to) {
      return { hasCycle: true, error: `Self-dependency detected on task ${from}.`, cycleNodes: [from] };
    }
    adj.get(from).push(to);
    inDegree.set(to, (inDegree.get(to) || 0) + 1);
  }

  const queue = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  let visited = 0;
  while (queue.length > 0) {
    const curr = queue.shift();
    visited++;
    for (const next of adj.get(curr) || []) {
      const nd = inDegree.get(next) - 1;
      inDegree.set(next, nd);
      if (nd === 0) queue.push(next);
    }
  }

  if (visited !== nodeSet.size) {
    const cycleNodes = [...inDegree.entries()].filter(([, d]) => d > 0).map(([id]) => id);
    return {
      hasCycle: true,
      error: `Dependency cycle detected involving tasks: ${cycleNodes.join(' -> ')}.`,
      cycleNodes
    };
  }
  return { hasCycle: false };
}

/**
 * Load configurable loop-detection thresholds from PostgreSQL.
 */
async function loadLoopConfig(db) {
  const r = await db.query('SELECT max_pair_ping_pong, max_task_handoffs, max_repeated_same_return, updated_by, updated_at FROM public.workflow_config WHERE id = 1');
  if (!r.rows.length) return { ...DEFAULT_LOOP_CONFIG };
  return {
    max_pair_ping_pong: Number(r.rows[0].max_pair_ping_pong) || DEFAULT_LOOP_CONFIG.max_pair_ping_pong,
    max_task_handoffs: Number(r.rows[0].max_task_handoffs) || DEFAULT_LOOP_CONFIG.max_task_handoffs,
    max_repeated_same_return: Number(r.rows[0].max_repeated_same_return) || DEFAULT_LOOP_CONFIG.max_repeated_same_return,
    updated_by: r.rows[0].updated_by,
    updated_at: r.rows[0].updated_at
  };
}

/**
 * Evaluate whether a proposed task transfer/return forms a circular hand-off loop.
 * Pure, testable function: separates legitimate single clarification returns from repeated loops.
 */
function evaluateHandoffLoop(historyRows, fromDeptId, toDeptId, config = DEFAULT_LOOP_CONFIG) {
  const transfers = (historyRows || []).filter((h) => h.handoff_type === 'TRANSFER' || h.handoff_type === 'RETURN');
  const pairKey = [norm(fromDeptId), norm(toDeptId)].sort().join('<->');

  // 1. Pair ping-pong (e.g., Drainage -> Road -> Drainage -> Road)
  const pairCount = transfers.filter((h) => {
    const k = [norm(h.from_department_id), norm(h.to_department_id)].sort().join('<->');
    return k === pairKey;
  }).length;
  if (pairCount >= Number(config.max_pair_ping_pong || 2)) {
    return {
      isLoop: true,
      loopType: 'PAIR_PING_PONG',
      reason: `Circular hand-off loop detected: departments ${fromDeptId} and ${toDeptId} have already exchanged this task ${pairCount} times (threshold: ${config.max_pair_ping_pong}). Automatic reassignment stopped for supervisor review.`
    };
  }

  // 2. Repeated returns by the same sending department
  const sameSenderCount = transfers.filter((h) => norm(h.from_department_id) === norm(fromDeptId)).length;
  if (sameSenderCount >= Number(config.max_repeated_same_return || 2)) {
    return {
      isLoop: true,
      loopType: 'REPEATED_SAME_RETURN',
      reason: `Repeated return loop detected: department ${fromDeptId} has already returned/transferred this task ${sameSenderCount} times (threshold: ${config.max_repeated_same_return}). Flagged for supervisor review.`
    };
  }

  // 3. Multi-department cycle (e.g., A -> B -> C -> A)
  const previouslySentAwayByTarget = transfers.some((h) => norm(h.from_department_id) === norm(toDeptId));
  if (previouslySentAwayByTarget && transfers.length >= 2) {
    const chain = transfers.map((h) => `${h.from_department_id}->${h.to_department_id}`).join(', ');
    return {
      isLoop: true,
      loopType: 'MULTI_DEPT_CYCLE',
      reason: `Multi-department hand-off cycle detected (${chain}, then ${fromDeptId}->${toDeptId}). Flagged for supervisor review.`
    };
  }

  // 4. Total hand-offs cap
  if (transfers.length >= Number(config.max_task_handoffs || 4)) {
    return {
      isLoop: true,
      loopType: 'EXCESSIVE_HANDOFFS',
      reason: `Maximum hand-off threshold reached (${transfers.length} transfers; limit: ${config.max_task_handoffs}). Flagged for supervisor review.`
    };
  }

  return { isLoop: false, pairCount, totalTransfers: transfers.length };
}

/**
 * Send deduplicated notifications to relevant authorized users (officers / supervisors / citizen).
 */
async function notifyUsers(db, { userIds = [], ticketId, message, dedupeKey = null }) {
  const uniqueIds = [...new Set(userIds.filter((id) => Number.isInteger(Number(id)) && Number(id) > 0).map(Number))];
  const inserted = [];
  for (const uid of uniqueIds) {
    const r = await db.query(
      `INSERT INTO public.notifications (user_id, ticket_id, message, dedupe_key)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
       RETURNING id, user_id, ticket_id, message, created_at`,
      [uid, ticketId, sec.text(message, 400), dedupeKey]
    );
    if (r.rows.length) inserted.push(r.rows[0]);
  }
  return inserted;
}

/**
 * Resolve user IDs in public.users for an officer (by staff_id or name) and/or senior supervisors.
 */
async function findUserIdsForNotification(db, { officerId = null, officerName = null, includeSeniors = false }) {
  const ids = [];
  if (officerId || officerName) {
    const r = await db.query(
      `SELECT id FROM public.users
       WHERE role = 'officer' AND (($1::text IS NOT NULL AND UPPER(staff_id) = UPPER($1)) OR ($2::text IS NOT NULL AND LOWER(name) = LOWER($2)))`,
      [officerId || null, officerName || null]
    );
    for (const row of r.rows) ids.push(row.id);
  }
  if (includeSeniors) {
    const s = await db.query(`SELECT id FROM public.users WHERE role = 'senior'`);
    for (const row of s.rows) ids.push(row.id);
  }
  return ids;
}

async function appendParentTimeline(db, ticketId, message) {
  const t = (await db.query('SELECT timeline FROM public.tickets WHERE id = $1 FOR UPDATE', [ticketId])).rows[0];
  if (!t) return;
  const nextTimeline = [...(Array.isArray(t.timeline) ? t.timeline : []), ['Just now', sec.text(message, 400)]];
  await db.query('UPDATE public.tickets SET timeline = $1::jsonb, updated_at = NOW() WHERE id = $2', [JSON.stringify(nextTimeline), ticketId]);
}

async function recordWorkflowEvent(db, { workflowId, taskId = null, ticketId, eventType, actorName = 'system', details, metadata = {} }) {
  await db.query(
    `INSERT INTO public.workflow_events (workflow_id, task_id, ticket_id, event_type, actor_name, details, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [workflowId, taskId, ticketId, eventType, sec.text(actorName, 80), sec.text(details, 500), JSON.stringify(metadata)]
  );
}

/**
 * Fetch complete workflow view (workflow + tasks + dependencies + hand-offs + events).
 */
async function getWorkflowById(db, workflowId) {
  const wf = (await db.query('SELECT * FROM public.complaint_workflows WHERE id = $1', [workflowId])).rows[0];
  if (!wf) return null;
  return hydrateWorkflow(db, wf);
}

async function getWorkflowByTicketId(db, ticketId) {
  const wf = (await db.query('SELECT * FROM public.complaint_workflows WHERE ticket_id = $1', [ticketId])).rows[0];
  if (!wf) return null;
  return hydrateWorkflow(db, wf);
}

async function hydrateWorkflow(db, wf) {
  const [tasksRes, depsRes, handoffsRes, eventsRes, holidays] = await Promise.all([
    db.query('SELECT * FROM public.department_tasks WHERE workflow_id = $1 ORDER BY id ASC', [wf.id]),
    db.query('SELECT * FROM public.task_dependencies WHERE workflow_id = $1 ORDER BY id ASC', [wf.id]),
    db.query('SELECT * FROM public.department_hand_offs WHERE workflow_id = $1 ORDER BY created_at ASC, id ASC', [wf.id]),
    db.query('SELECT * FROM public.workflow_events WHERE workflow_id = $1 ORDER BY created_at DESC, id DESC LIMIT 60', [wf.id]),
    businessSla.loadHolidaysFromDb(db)
  ]);

  const now = new Date();
  const taskById = new Map(tasksRes.rows.map((t) => [Number(t.id), t]));
  const tasks = tasksRes.rows.map((t) => {
    const prereqIds = depsRes.rows.filter((d) => Number(d.dependent_task_id) === Number(t.id)).map((d) => Number(d.prerequisite_task_id));
    const depIds = depsRes.rows.filter((d) => Number(d.prerequisite_task_id) === Number(t.id)).map((d) => Number(d.dependent_task_id));
    const unmetPrereqs = prereqIds
      .map((pid) => taskById.get(pid))
      .filter((pt) => pt && pt.status !== 'COMPLETED')
      .map((pt) => ({ id: Number(pt.id), task_code: pt.task_code, title: pt.title, department_name: pt.department_name, status: pt.status }));

    const remainingBusinessSec = t.due_at ? businessSla.getRemainingBusinessSeconds(now, new Date(t.due_at), holidays) : null;
    return {
      ...t,
      id: Number(t.id),
      workflow_id: Number(t.workflow_id),
      sla_hours: Number(t.sla_hours),
      due_at_ist: t.due_at ? businessSla.formatIst(t.due_at) : null,
      sla_start_ist: t.sla_start_at ? businessSla.formatIst(t.sla_start_at) : null,
      remaining_business_sec: remainingBusinessSec,
      prerequisite_task_ids: prereqIds,
      dependent_task_ids: depIds,
      unmet_prerequisites: unmetPrereqs
    };
  });

  const totalTasks = tasks.length;
  const completedTasks = tasks.filter((t) => t.status === 'COMPLETED').length;
  const blockedTasks = tasks.filter((t) => t.status === 'BLOCKED' || t.status === 'WAITING_FOR_DEPENDENCY').length;
  const escalatedTasks = tasks.filter((t) => t.status === 'ESCALATED' || t.supervisor_review_required).length;

  return {
    ...wf,
    id: Number(wf.id),
    progress: {
      total: totalTasks,
      completed: completedTasks,
      blocked: blockedTasks,
      escalated: escalatedTasks,
      percent: totalTasks ? Math.round((completedTasks / totalTasks) * 100) : 0
    },
    tasks,
    dependencies: depsRes.rows.map((d) => ({
      id: Number(d.id),
      prerequisite_task_id: Number(d.prerequisite_task_id),
      dependent_task_id: Number(d.dependent_task_id)
    })),
    handoffs: handoffsRes.rows,
    events: eventsRes.rows
  };
}

/**
 * Create a complete multi-department workflow atomically inside an existing DB transaction.
 * Supports idempotencyKey so duplicate requests never create duplicate workflows/tasks.
 */
async function createWorkflow(db, {
  ticketId,
  title,
  tasks = [],
  dependencies = [],
  idempotencyKey = null,
  actor = { id: null, name: 'system' },
  nowDate = new Date()
}) {
  // 1. Idempotency check
  if (idempotencyKey) {
    const existingByKey = await db.query('SELECT * FROM public.complaint_workflows WHERE idempotency_key = $1', [idempotencyKey]);
    if (existingByKey.rows.length) {
      return { workflow: await hydrateWorkflow(db, existingByKey.rows[0]), idempotent: true };
    }
  }

  // 2. Validate parent complaint exists
  const ticketRes = await db.query('SELECT * FROM public.tickets WHERE id = $1 FOR UPDATE', [ticketId]);
  if (!ticketRes.rows.length) {
    const err = new Error('Parent complaint not found.');
    err.statusCode = 404;
    throw err;
  }
  const ticket = ticketRes.rows[0];

  const existingWf = await db.query('SELECT * FROM public.complaint_workflows WHERE ticket_id = $1', [ticketId]);
  if (existingWf.rows.length) {
    const err = new Error(`A workflow already exists for complaint ${ticketId}.`);
    err.statusCode = 409;
    throw err;
  }

  if (!Array.isArray(tasks) || tasks.length === 0) {
    const err = new Error('At least one department task is required to create a workflow.');
    err.statusCode = 400;
    throw err;
  }

  // 3. Validate task codes & check for dependency cycles BEFORE inserting anything
  const seenCodes = new Set();
  const normalizedTasks = [];
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i] || {};
    const code = sec.text(t.task_code || `T${i + 1}`, 32).toUpperCase();
    if (!code || seenCodes.has(code)) {
      const err = new Error(`Duplicate or invalid task_code "${code}" at index ${i}.`);
      err.statusCode = 400;
      throw err;
    }
    seenCodes.add(code);

    const dept = await resolveDepartment(db, t.department_id, t.department_name);
    if (!dept) {
      const err = new Error(`Task ${code} is missing a valid department_id or department_name.`);
      err.statusCode = 400;
      throw err;
    }

    const slaHours = Number(t.sla_hours || 8.5);
    if (!Number.isFinite(slaHours) || slaHours <= 0 || slaHours > 720) {
      const err = new Error(`Task ${code} must have a positive sla_hours value (0 < hours <= 720).`);
      err.statusCode = 400;
      throw err;
    }

    const taskTitle = sec.text(t.title, 160);
    if (!taskTitle || taskTitle.length < 3) {
      const err = new Error(`Task ${code} requires a descriptive title (at least 3 characters).`);
      err.statusCode = 400;
      throw err;
    }

    const officer = resolveOfficer(t.assigned_officer_id, t.assigned_officer_name, dept.department_name, dept.department_id);
    normalizedTasks.push({
      task_code: code,
      department_id: dept.department_id,
      department_name: dept.department_name,
      assigned_officer_id: officer.officer_id,
      assigned_officer_name: officer.officer_name,
      title: taskTitle,
      description: sec.text(t.description || '', 800),
      sla_hours: slaHours,
      requires_verification: Boolean(t.requires_verification),
      idempotency_key: t.idempotency_key ? sec.text(t.idempotency_key, 120) : null
    });
  }

  const normalizedEdges = (dependencies || []).map((d) => ({
    from: String(d.prerequisite_task_code || d.from || '').trim().toUpperCase(),
    to: String(d.dependent_task_code || d.to || '').trim().toUpperCase()
  }));

  const cycleCheck = detectDependencyCycle(normalizedTasks.map((t) => t.task_code), normalizedEdges);
  if (cycleCheck.hasCycle) {
    const err = new Error(cycleCheck.error);
    err.statusCode = 400;
    throw err;
  }

  // 4. Insert workflow header (note: parent ticket created_at & due_at are NOT reset!)
  const wfTitle = sec.text(title || `Multi-Department Workflow for ${ticket.id}`, 180);
  const wfInsert = await db.query(
    `INSERT INTO public.complaint_workflows (ticket_id, title, status, created_by_user_id, created_by_name, idempotency_key)
     VALUES ($1, $2, 'ACTIVE', $3, $4, $5)
     RETURNING *`,
    [ticketId, wfTitle, actor.id || null, sec.text(actor.name || 'system', 80), idempotencyKey || null]
  );
  const wf = wfInsert.rows[0];

  // 5. Load official holidays once for business-hours SLA calculations
  const holidays = await businessSla.loadHolidaysFromDb(db);
  const dependentCodes = new Set(normalizedEdges.map((e) => e.to));
  const codeToTaskRow = new Map();

  for (const nt of normalizedTasks) {
    const isBlocked = dependentCodes.has(nt.task_code);
    const initialStatus = isBlocked ? 'BLOCKED' : (nt.assigned_officer_name ? 'ASSIGNED' : 'READY');
    const slaStartAt = isBlocked ? null : businessSla.getNextWorkingTime(nowDate, holidays);
    const dueAt = isBlocked ? null : businessSla.calculateBusinessDeadline(nowDate, nt.sla_hours, holidays);
    const deadlineHistory = isBlocked
      ? [{ at: nowDate.toISOString(), status: 'BLOCKED', reason: 'SLA clock paused until prerequisite task(s) complete.' }]
      : [{ at: nowDate.toISOString(), slaStartAt: slaStartAt.toISOString(), newDueAt: dueAt.toISOString(), reason: `Initial task SLA (${nt.sla_hours} working hrs, Asia/Kolkata business schedule)` }];

    const taskRes = await db.query(
      `INSERT INTO public.department_tasks (
        workflow_id, ticket_id, task_code, department_id, department_name,
        assigned_officer_id, assigned_officer_name, title, description,
        status, requires_verification, verification_status,
        sla_hours, sla_start_at, due_at, deadline_history, idempotency_key
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17)
      RETURNING *`,
      [
        wf.id, ticketId, nt.task_code, nt.department_id, nt.department_name,
        nt.assigned_officer_id, nt.assigned_officer_name, nt.title, nt.description,
        initialStatus, nt.requires_verification, nt.requires_verification ? 'PENDING' : 'NOT_REQUIRED',
        nt.sla_hours, slaStartAt, dueAt, JSON.stringify(deadlineHistory), nt.idempotency_key
      ]
    );
    const taskRow = taskRes.rows[0];
    codeToTaskRow.set(nt.task_code, taskRow);

    // Record initial assignment in hand-off ledger
    await db.query(
      `INSERT INTO public.department_hand_offs (
        workflow_id, task_id, ticket_id, from_department_id, from_department_name,
        to_department_id, to_department_name, handoff_type, reason, actor_user_id, actor_name
      ) VALUES ($1,$2,$3,NULL,'Workflow Coordinator',$4,$5,'INITIAL_ASSIGN',$6,$7,$8)`,
      [
        wf.id, taskRow.id, ticketId, nt.department_id, nt.department_name,
        isBlocked ? `Assigned (waiting for prerequisites)` : `Assigned and ready to start (due ${businessSla.formatIst(dueAt)})`,
        actor.id || null, sec.text(actor.name || 'system', 80)
      ]
    );

    // Notify assigned officer immediately for unlocked tasks
    if (!isBlocked) {
      const targetIds = await findUserIdsForNotification(db, {
        officerId: nt.assigned_officer_id,
        officerName: nt.assigned_officer_name
      });
      await notifyUsers(db, {
        userIds: targetIds,
        ticketId,
        message: `New department task [${nt.task_code}] "${nt.title}" assigned to ${nt.department_name} for complaint ${ticketId} (Due: ${businessSla.formatIst(dueAt)}).`,
        dedupeKey: `wf:${wf.id}:task:${taskRow.id}:assigned`
      });
    }
  }

  // 6. Insert dependency edges
  for (const edge of normalizedEdges) {
    const pre = codeToTaskRow.get(edge.from);
    const dep = codeToTaskRow.get(edge.to);
    await db.query(
      `INSERT INTO public.task_dependencies (workflow_id, prerequisite_task_id, dependent_task_id)
       VALUES ($1, $2, $3)`,
      [wf.id, pre.id, dep.id]
    );
  }

  const deptList = [...new Set(normalizedTasks.map((t) => t.department_name))].join(', ');
  await recordWorkflowEvent(db, {
    workflowId: wf.id,
    ticketId,
    eventType: 'WORKFLOW_CREATED',
    actorName: actor.name || 'system',
    details: `Multi-department workflow created with ${normalizedTasks.length} tasks across: ${deptList}.`,
    metadata: { taskCount: normalizedTasks.length, dependencyCount: normalizedEdges.length }
  });
  await appendParentTimeline(db, ticketId, `Multi-department workflow started (${normalizedTasks.length} tasks: ${deptList}). Original complaint deadline preserved.`);
  await run.appendAudit(db, actor.id ? `user:${actor.id}` : 'system', 'WORKFLOW_CREATED', `${ticketId}:${wf.id}`);

  return { workflow: await hydrateWorkflow(db, wf), idempotent: false };
}

/**
 * Add a single task to an existing workflow (with idempotency).
 */
async function addTaskToWorkflow(db, workflowId, taskInput, actor, nowDate = new Date()) {
  if (taskInput.idempotency_key) {
    const dup = await db.query('SELECT * FROM public.department_tasks WHERE idempotency_key = $1', [taskInput.idempotency_key]);
    if (dup.rows.length) return { task: dup.rows[0], idempotent: true };
  }
  const wf = (await db.query('SELECT * FROM public.complaint_workflows WHERE id = $1 FOR UPDATE', [workflowId])).rows[0];
  if (!wf) { const err = new Error('Workflow not found.'); err.statusCode = 404; throw err; }

  const existingTasks = (await db.query('SELECT task_code FROM public.department_tasks WHERE workflow_id = $1', [workflowId])).rows;
  const code = sec.text(taskInput.task_code || `T${existingTasks.length + 1}`, 32).toUpperCase();
  const dept = await resolveDepartment(db, taskInput.department_id, taskInput.department_name);
  if (!dept) { const err = new Error('Valid department_id or department_name is required.'); err.statusCode = 400; throw err; }

  const slaHours = Number(taskInput.sla_hours || 8.5);
  if (!Number.isFinite(slaHours) || slaHours <= 0 || slaHours > 720) {
    const err = new Error('sla_hours must be positive (<= 720).');
    err.statusCode = 400;
    throw err;
  }
  const title = sec.text(taskInput.title, 160);
  if (!title || title.length < 3) { const err = new Error('Task title is required.'); err.statusCode = 400; throw err; }

  const officer = resolveOfficer(taskInput.assigned_officer_id, taskInput.assigned_officer_name, dept.department_name, dept.department_id);
  const holidays = await businessSla.loadHolidaysFromDb(db);
  const slaStartAt = businessSla.getNextWorkingTime(nowDate, holidays);
  const dueAt = businessSla.calculateBusinessDeadline(nowDate, slaHours, holidays);
  const deadlineHistory = [{ at: nowDate.toISOString(), slaStartAt: slaStartAt.toISOString(), newDueAt: dueAt.toISOString(), reason: `Task added (${slaHours} working hrs)` }];
  const status = officer.officer_name ? 'ASSIGNED' : 'READY';

  const ins = await db.query(
    `INSERT INTO public.department_tasks (
      workflow_id, ticket_id, task_code, department_id, department_name,
      assigned_officer_id, assigned_officer_name, title, description,
      status, requires_verification, verification_status,
      sla_hours, sla_start_at, due_at, deadline_history, idempotency_key
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17)
    RETURNING *`,
    [
      wf.id, wf.ticket_id, code, dept.department_id, dept.department_name,
      officer.officer_id, officer.officer_name, title, sec.text(taskInput.description || '', 800),
      status, Boolean(taskInput.requires_verification), taskInput.requires_verification ? 'PENDING' : 'NOT_REQUIRED',
      slaHours, slaStartAt, dueAt, JSON.stringify(deadlineHistory), taskInput.idempotency_key || null
    ]
  );
  const taskRow = ins.rows[0];

  // If workflow was previously COMPLETED, reopen it to ACTIVE since a new required task was added
  if (wf.status === 'COMPLETED') {
    await db.query(`UPDATE public.complaint_workflows SET status = 'ACTIVE', completed_at = NULL, updated_at = NOW() WHERE id = $1`, [wf.id]);
  }

  await recordWorkflowEvent(db, {
    workflowId: wf.id,
    taskId: taskRow.id,
    ticketId: wf.ticket_id,
    eventType: 'TASK_ADDED',
    actorName: actor.name || 'system',
    details: `Added task [${code}] "${title}" for ${dept.department_name} (Due: ${businessSla.formatIst(dueAt)}).`
  });

  const targetIds = await findUserIdsForNotification(db, { officerId: officer.officer_id, officerName: officer.officer_name });
  await notifyUsers(db, {
    userIds: targetIds,
    ticketId: wf.ticket_id,
    message: `New task [${code}] "${title}" assigned to ${dept.department_name} for complaint ${wf.ticket_id}.`,
    dedupeKey: `wf:${wf.id}:task:${taskRow.id}:assigned`
  });

  return { task: taskRow, idempotent: false };
}

/**
 * Add a dependency edge between two tasks in a workflow (rejects cycles!).
 */
async function addDependency(db, workflowId, prerequisiteTaskId, dependentTaskId, actor) {
  const tasksRes = await db.query('SELECT * FROM public.department_tasks WHERE workflow_id = $1 FOR UPDATE', [workflowId]);
  if (!tasksRes.rows.length) { const err = new Error('Workflow not found.'); err.statusCode = 404; throw err; }

  const depsRes = await db.query('SELECT prerequisite_task_id, dependent_task_id FROM public.task_dependencies WHERE workflow_id = $1', [workflowId]);
  const nodeIds = tasksRes.rows.map((t) => String(t.id));
  const edges = [
    ...depsRes.rows.map((d) => ({ from: String(d.prerequisite_task_id), to: String(d.dependent_task_id) })),
    { from: String(prerequisiteTaskId), to: String(dependentTaskId) }
  ];

  const cycleCheck = detectDependencyCycle(nodeIds, edges);
  if (cycleCheck.hasCycle) {
    const err = new Error(cycleCheck.error);
    err.statusCode = 400;
    throw err;
  }

  await db.query(
    `INSERT INTO public.task_dependencies (workflow_id, prerequisite_task_id, dependent_task_id)
     VALUES ($1, $2, $3) ON CONFLICT (prerequisite_task_id, dependent_task_id) DO NOTHING`,
    [workflowId, prerequisiteTaskId, dependentTaskId]
  );

  const preTask = tasksRes.rows.find((t) => Number(t.id) === Number(prerequisiteTaskId));
  const depTask = tasksRes.rows.find((t) => Number(t.id) === Number(dependentTaskId));

  // If prerequisite isn't completed yet and dependent hasn't completed, mark dependent BLOCKED
  if (preTask && depTask && preTask.status !== 'COMPLETED' && !['COMPLETED', 'PENDING_VERIFICATION'].includes(depTask.status)) {
    await db.query(`UPDATE public.department_tasks SET status = 'BLOCKED', updated_at = NOW() WHERE id = $1`, [depTask.id]);
  }

  await recordWorkflowEvent(db, {
    workflowId,
    taskId: depTask?.id || null,
    ticketId: preTask.ticket_id,
    eventType: 'DEPENDENCY_ADDED',
    actorName: actor.name || 'system',
    details: `Dependency added: [${preTask.task_code}] must complete before [${depTask.task_code}].`
  });

  return getWorkflowById(db, workflowId);
}

/**
 * Unlock any downstream dependent tasks whose prerequisites are now ALL COMPLETED,
 * and check whether the entire workflow is now COMPLETED.
 */
async function unlockDependentsAndCheckCompletion(db, completedTask, actor, nowDate = new Date()) {
  const wfId = completedTask.workflow_id;
  const ticketId = completedTask.ticket_id;
  const holidays = await businessSla.loadHolidaysFromDb(db);

  // Find tasks that depend on completedTask
  const depEdges = await db.query(
    `SELECT dependent_task_id FROM public.task_dependencies WHERE workflow_id = $1 AND prerequisite_task_id = $2`,
    [wfId, completedTask.id]
  );

  const unlockedTasks = [];
  for (const row of depEdges.rows) {
    const depTaskId = row.dependent_task_id;
    const depTask = (await db.query('SELECT * FROM public.department_tasks WHERE id = $1 FOR UPDATE', [depTaskId])).rows[0];
    if (!depTask || !['BLOCKED', 'WAITING_FOR_DEPENDENCY'].includes(depTask.status)) continue;

    // Check if ALL prerequisites of depTask are COMPLETED
    const unmet = await db.query(
      `SELECT dt.id, dt.task_code, dt.status
       FROM public.task_dependencies td
       JOIN public.department_tasks dt ON dt.id = td.prerequisite_task_id
       WHERE td.dependent_task_id = $1 AND dt.status <> 'COMPLETED'`,
      [depTaskId]
    );
    if (unmet.rows.length > 0) continue;

    // All prerequisites satisfied -> unlock & start business-hours SLA clock now!
    const nextStatus = depTask.assigned_officer_name ? 'ASSIGNED' : 'READY';
    const slaStartAt = businessSla.getNextWorkingTime(nowDate, holidays);
    const dueAt = businessSla.calculateBusinessDeadline(nowDate, Number(depTask.sla_hours), holidays);
    const hist = Array.isArray(depTask.deadline_history) ? [...depTask.deadline_history] : [];
    hist.push({
      at: nowDate.toISOString(),
      slaStartAt: slaStartAt.toISOString(),
      newDueAt: dueAt.toISOString(),
      reason: `Unlocked after [${completedTask.task_code}] completed; business-hours SLA (${depTask.sla_hours} working hrs) started.`
    });

    const upd = await db.query(
      `UPDATE public.department_tasks
       SET status = $1, sla_start_at = $2, due_at = $3, deadline_history = $4::jsonb, updated_at = NOW()
       WHERE id = $5 RETURNING *`,
      [nextStatus, slaStartAt, dueAt, JSON.stringify(hist), depTaskId]
    );
    const unlocked = upd.rows[0];
    unlockedTasks.push(unlocked);

    // Record automatic hand-off from completedTask's department -> unlocked task's department
    await db.query(
      `INSERT INTO public.department_hand_offs (
        workflow_id, task_id, ticket_id, from_department_id, from_department_name,
        to_department_id, to_department_name, handoff_type, reason, actor_user_id, actor_name, idempotency_key
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,'DEPENDENCY_UNLOCK',$8,$9,$10,$11)
      ON CONFLICT (idempotency_key) DO NOTHING`,
      [
        wfId, unlocked.id, ticketId,
        completedTask.department_id, completedTask.department_name,
        unlocked.department_id, unlocked.department_name,
        `Prerequisite [${completedTask.task_code}] completed by ${completedTask.department_name}. Task [${unlocked.task_code}] is now eligible (Due: ${businessSla.formatIst(dueAt)}).`,
        actor.id || null, sec.text(actor.name || 'system', 80),
        `unlock:${wfId}:${completedTask.id}->${unlocked.id}`
      ]
    );

    await recordWorkflowEvent(db, {
      workflowId: wfId,
      taskId: unlocked.id,
      ticketId,
      eventType: 'DEPENDENCY_UNLOCKED',
      actorName: actor.name || 'system',
      details: `Task [${unlocked.task_code}] (${unlocked.department_name}) unlocked after [${completedTask.task_code}] completed. Due: ${businessSla.formatIst(dueAt)}.`
    });
    await appendParentTimeline(db, ticketId, `Hand-off: ${completedTask.department_name} completed [${completedTask.task_code}] → ${unlocked.department_name} unlocked for [${unlocked.task_code}].`);

    const targetIds = await findUserIdsForNotification(db, {
      officerId: unlocked.assigned_officer_id,
      officerName: unlocked.assigned_officer_name
    });
    await notifyUsers(db, {
      userIds: targetIds,
      ticketId,
      message: `Hand-off ready: Dependency [${completedTask.task_code}] finished. Your task [${unlocked.task_code}] "${unlocked.title}" for ${ticketId} is now unlocked (Due: ${businessSla.formatIst(dueAt)}).`,
      dedupeKey: `wf:${wfId}:task:${unlocked.id}:unlocked_by:${completedTask.id}`
    });
  }

  // Check if ALL tasks in workflow are now COMPLETED
  const remaining = await db.query(
    `SELECT COUNT(*)::int AS cnt FROM public.department_tasks WHERE workflow_id = $1 AND status <> 'COMPLETED'`,
    [wfId]
  );
  let workflowCompleted = false;
  if (remaining.rows[0].cnt === 0) {
    workflowCompleted = true;
    await db.query(
      `UPDATE public.complaint_workflows SET status = 'COMPLETED', completed_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [wfId]
    );
    await recordWorkflowEvent(db, {
      workflowId: wfId,
      ticketId,
      eventType: 'WORKFLOW_COMPLETED',
      actorName: actor.name || 'system',
      details: 'All department tasks completed. Parent complaint is now eligible for final resolution.'
    });
    await appendParentTimeline(db, ticketId, 'All multi-department workflow tasks completed. Ready for final complaint resolution.');

    const seniorIds = await findUserIdsForNotification(db, { includeSeniors: true });
    await notifyUsers(db, {
      userIds: seniorIds,
      ticketId,
      message: `All department tasks for complaint ${ticketId} are complete. Ready for final resolution.`,
      dedupeKey: `wf:${wfId}:completed`
    });
  }

  return { unlockedTasks, workflowCompleted };
}

/**
 * Helper to fetch unmet prerequisites for a task.
 */
async function getUnmetPrerequisites(db, taskId) {
  const r = await db.query(
    `SELECT dt.id, dt.task_code, dt.title, dt.department_name, dt.status
     FROM public.task_dependencies td
     JOIN public.department_tasks dt ON dt.id = td.prerequisite_task_id
     WHERE td.dependent_task_id = $1 AND dt.status <> 'COMPLETED'`,
    [taskId]
  );
  return r.rows;
}

/**
 * Accept a READY/ASSIGNED task hand-off.
 */
async function acceptTask(db, taskId, user) {
  const task = (await db.query('SELECT * FROM public.department_tasks WHERE id = $1 FOR UPDATE', [taskId])).rows[0];
  if (!task) { const err = new Error('Task not found.'); err.statusCode = 404; throw err; }
  if (!canUserActOnTask(user, task)) { const err = new Error('Not authorized to act on another department\'s task.'); err.statusCode = 403; throw err; }

  const unmet = await getUnmetPrerequisites(db, task.id);
  if (unmet.length > 0 || task.status === 'BLOCKED' || task.status === 'WAITING_FOR_DEPENDENCY') {
    const names = unmet.map((u) => `[${u.task_code}] ${u.department_name} (${u.status})`).join(', ');
    const err = new Error(`Cannot accept task [${task.task_code}]: waiting for prerequisite task(s) to complete: ${names || 'dependency unmet'}.`);
    err.statusCode = 409;
    throw err;
  }
  if (task.status === 'ESCALATED' && user.role !== 'senior') {
    const err = new Error('Task is escalated for supervisor review. Only a senior supervisor can resume or reassign it.');
    err.statusCode = 409;
    throw err;
  }
  if (task.status === 'COMPLETED') {
    const err = new Error('Task is already completed.');
    err.statusCode = 409;
    throw err;
  }

  const officerId = task.assigned_officer_id || user.staff_id || null;
  const officerName = task.assigned_officer_name || user.name;
  const upd = await db.query(
    `UPDATE public.department_tasks
     SET status = 'ASSIGNED', assigned_officer_id = $1, assigned_officer_name = $2, updated_at = NOW()
     WHERE id = $3 RETURNING *`,
    [officerId, officerName, task.id]
  );

  await recordWorkflowEvent(db, {
    workflowId: task.workflow_id,
    taskId: task.id,
    ticketId: task.ticket_id,
    eventType: 'TASK_ACCEPTED',
    actorName: user.name,
    details: `Task [${task.task_code}] accepted by ${user.name} (${task.department_name}).`
  });

  return upd.rows[0];
}

/**
 * Start or update task progress (blocks if dependencies unmet or wrong department).
 */
async function updateTaskProgress(db, taskId, user, { status = 'IN_PROGRESS', note = '' } = {}) {
  const task = (await db.query('SELECT * FROM public.department_tasks WHERE id = $1 FOR UPDATE', [taskId])).rows[0];
  if (!task) { const err = new Error('Task not found.'); err.statusCode = 404; throw err; }
  if (!canUserActOnTask(user, task)) { const err = new Error('Not authorized to update another department\'s task.'); err.statusCode = 403; throw err; }

  const unmet = await getUnmetPrerequisites(db, task.id);
  if (unmet.length > 0 || task.status === 'BLOCKED' || task.status === 'WAITING_FOR_DEPENDENCY') {
    const names = unmet.map((u) => `[${u.task_code}] ${u.department_name} (${u.status})`).join(', ');
    const err = new Error(`Cannot start task [${task.task_code}]: blocked until prerequisite task(s) finish: ${names || 'dependency unmet'}.`);
    err.statusCode = 409;
    throw err;
  }
  if (task.status === 'ESCALATED' && user.role !== 'senior') {
    const err = new Error('Task is under supervisor review due to escalation/loop detection.');
    err.statusCode = 409;
    throw err;
  }
  if (task.status === 'COMPLETED') {
    const err = new Error('Cannot modify a completed task.');
    err.statusCode = 409;
    throw err;
  }

  const nextStatus = status === 'WAITING_FOR_DEPENDENCY' ? 'WAITING_FOR_DEPENDENCY' : 'IN_PROGRESS';
  const upd = await db.query(
    `UPDATE public.department_tasks
     SET status = $1, assigned_officer_id = COALESCE(assigned_officer_id, $2), assigned_officer_name = COALESCE(assigned_officer_name, $3), updated_at = NOW()
     WHERE id = $4 RETURNING *`,
    [nextStatus, user.staff_id || null, user.name, task.id]
  );

  await recordWorkflowEvent(db, {
    workflowId: task.workflow_id,
    taskId: task.id,
    ticketId: task.ticket_id,
    eventType: 'TASK_PROGRESS',
    actorName: user.name,
    details: `Task [${task.task_code}] marked ${nextStatus} by ${user.name}${note ? `: ${sec.text(note, 240)}` : ''}.`
  });

  return upd.rows[0];
}

/**
 * Submit task completion (with optional evidence).
 * If requires_verification is true, moves to PENDING_VERIFICATION and notifies supervisors;
 * otherwise marks COMPLETED immediately and unlocks downstream dependent tasks.
 */
async function completeTask(db, taskId, user, { note = '', evidence = [], nowDate = new Date() } = {}) {
  const task = (await db.query('SELECT * FROM public.department_tasks WHERE id = $1 FOR UPDATE', [taskId])).rows[0];
  if (!task) { const err = new Error('Task not found.'); err.statusCode = 404; throw err; }
  if (!canUserActOnTask(user, task)) { const err = new Error('Not authorized to complete another department\'s task.'); err.statusCode = 403; throw err; }

  const unmet = await getUnmetPrerequisites(db, task.id);
  if (unmet.length > 0 || task.status === 'BLOCKED' || task.status === 'WAITING_FOR_DEPENDENCY') {
    const names = unmet.map((u) => `[${u.task_code}] ${u.department_name}`).join(', ');
    const err = new Error(`Cannot complete task [${task.task_code}]: prerequisite task(s) are not complete: ${names}.`);
    err.statusCode = 409;
    throw err;
  }
  if (task.status === 'ESCALATED' && user.role !== 'senior') {
    const err = new Error('Task is escalated for supervisor review.');
    err.statusCode = 409;
    throw err;
  }
  if (task.status === 'COMPLETED') {
    return { task, unlockedTasks: [], workflowCompleted: false, alreadyCompleted: true };
  }

  const cleanNote = sec.text(note, 500);
  const cleanEvidence = Array.isArray(evidence) ? evidence.slice(0, 5) : [];
  const needsVerification = Boolean(task.requires_verification) && user.role !== 'senior';

  if (needsVerification) {
    const upd = await db.query(
      `UPDATE public.department_tasks
       SET status = 'PENDING_VERIFICATION', verification_status = 'PENDING',
           completion_note = $1, evidence_json = $2::jsonb, updated_at = NOW()
       WHERE id = $3 RETURNING *`,
      [cleanNote, JSON.stringify(cleanEvidence), task.id]
    );
    await recordWorkflowEvent(db, {
      workflowId: task.workflow_id,
      taskId: task.id,
      ticketId: task.ticket_id,
      eventType: 'VERIFICATION_REQUESTED',
      actorName: user.name,
      details: `${task.department_name} submitted [${task.task_code}] for completion verification.${cleanNote ? ` Note: ${cleanNote}` : ''}`
    });
    const seniorIds = await findUserIdsForNotification(db, { includeSeniors: true });
    await notifyUsers(db, {
      userIds: seniorIds,
      ticketId: task.ticket_id,
      message: `Verification requested: ${task.department_name} submitted task [${task.task_code}] "${task.title}" on ${task.ticket_id}.`,
      dedupeKey: `wf:${task.workflow_id}:task:${task.id}:verify_req:${upd.rows[0].updated_at.toISOString().slice(0, 16)}`
    });
    return { task: upd.rows[0], unlockedTasks: [], workflowCompleted: false, pendingVerification: true };
  }

  // Mark COMPLETED directly (or when senior completes)
  const upd = await db.query(
    `UPDATE public.department_tasks
     SET status = 'COMPLETED', verification_status = CASE WHEN requires_verification THEN 'VERIFIED' ELSE 'NOT_REQUIRED' END,
         verified_by = CASE WHEN requires_verification THEN $1 ELSE verified_by END,
         verified_at = CASE WHEN requires_verification THEN $2 ELSE verified_at END,
         completed_at = $2, completion_note = $3, evidence_json = $4::jsonb, updated_at = NOW()
     WHERE id = $5 RETURNING *`,
    [user.name, nowDate, cleanNote, JSON.stringify(cleanEvidence), task.id]
  );
  const doneTask = upd.rows[0];

  await recordWorkflowEvent(db, {
    workflowId: task.workflow_id,
    taskId: task.id,
    ticketId: task.ticket_id,
    eventType: 'TASK_COMPLETED',
    actorName: user.name,
    details: `Task [${task.task_code}] completed by ${user.name} (${task.department_name}).${cleanNote ? ` ${cleanNote}` : ''}`
  });
  await appendParentTimeline(db, task.ticket_id, `Department task [${task.task_code}] (${task.department_name}) completed.`);
  await run.appendAudit(db, `user:${user.id}`, 'WORKFLOW_TASK_COMPLETED', `${task.ticket_id}:${task.task_code}`);

  const seniorIds = await findUserIdsForNotification(db, { includeSeniors: true });
  await notifyUsers(db, {
    userIds: seniorIds,
    ticketId: task.ticket_id,
    message: `Task [${task.task_code}] "${task.title}" completed by ${task.department_name} on complaint ${task.ticket_id}.`,
    dedupeKey: `wf:${task.workflow_id}:task:${task.id}:completed`
  });

  const { unlockedTasks, workflowCompleted } = await unlockDependentsAndCheckCompletion(db, doneTask, user, nowDate);
  return { task: doneTask, unlockedTasks, workflowCompleted, pendingVerification: false };
}

/**
 * Verify or reject a PENDING_VERIFICATION task (Senior / Supervisor only).
 */
async function verifyTaskCompletion(db, taskId, user, { approved = true, note = '', nowDate = new Date() } = {}) {
  if (user.role !== 'senior') {
    const err = new Error('Only senior supervisors can verify task completion.');
    err.statusCode = 403;
    throw err;
  }
  const task = (await db.query('SELECT * FROM public.department_tasks WHERE id = $1 FOR UPDATE', [taskId])).rows[0];
  if (!task) { const err = new Error('Task not found.'); err.statusCode = 404; throw err; }
  if (task.status !== 'PENDING_VERIFICATION') {
    const err = new Error(`Task [${task.task_code}] is not pending verification (current status: ${task.status}).`);
    err.statusCode = 409;
    throw err;
  }

  const cleanNote = sec.text(note, 400);
  if (!approved) {
    const upd = await db.query(
      `UPDATE public.department_tasks
       SET status = 'REJECTED', verification_status = 'REJECTED', verified_by = $1, verified_at = $2, updated_at = NOW()
       WHERE id = $3 RETURNING *`,
      [user.name, nowDate, task.id]
    );
    await recordWorkflowEvent(db, {
      workflowId: task.workflow_id,
      taskId: task.id,
      ticketId: task.ticket_id,
      eventType: 'TASK_VERIFICATION_REJECTED',
      actorName: user.name,
      details: `Verification rejected for [${task.task_code}] by ${user.name}${cleanNote ? `: ${cleanNote}` : ''}.`
    });
    const officerIds = await findUserIdsForNotification(db, { officerId: task.assigned_officer_id, officerName: task.assigned_officer_name });
    await notifyUsers(db, {
      userIds: officerIds,
      ticketId: task.ticket_id,
      message: `Task [${task.task_code}] verification rejected by ${user.name}: ${cleanNote || 'Please rework and resubmit.'}`,
      dedupeKey: `wf:${task.workflow_id}:task:${task.id}:rejected:${nowDate.toISOString().slice(0, 16)}`
    });
    return { task: upd.rows[0], unlockedTasks: [], workflowCompleted: false };
  }

  const upd = await db.query(
    `UPDATE public.department_tasks
     SET status = 'COMPLETED', verification_status = 'VERIFIED',
         verified_by = $1, verified_at = $2, completed_at = $2, updated_at = NOW()
     WHERE id = $3 RETURNING *`,
    [user.name, nowDate, task.id]
  );
  const doneTask = upd.rows[0];

  await recordWorkflowEvent(db, {
    workflowId: task.workflow_id,
    taskId: task.id,
    ticketId: task.ticket_id,
    eventType: 'TASK_VERIFIED',
    actorName: user.name,
    details: `Task [${task.task_code}] verified complete by ${user.name}.${cleanNote ? ` ${cleanNote}` : ''}`
  });
  await appendParentTimeline(db, task.ticket_id, `Supervisor ${user.name} verified completion of [${task.task_code}] (${task.department_name}).`);

  const { unlockedTasks, workflowCompleted } = await unlockDependentsAndCheckCompletion(db, doneTask, user, nowDate);
  return { task: doneTask, unlockedTasks, workflowCompleted };
}

/**
 * Return or transfer a task to another department with mandatory reason.
 * Runs loop detection BEFORE reassigning:
 *  - Legitimate return -> recorded, reassigned, parent SLA preserved, receiving dept notified.
 *  - Circular loop -> reassignment STOPPED, task preserved & marked ESCALATED + supervisor_review_required,
 *    supervisors notified, audit logged.
 */
async function returnOrTransferTask(db, taskId, user, {
  targetDepartmentId,
  targetDepartmentName = '',
  reason = '',
  handoffType = 'RETURN',
  idempotencyKey = null,
  nowDate = new Date()
} = {}) {
  // 1. Idempotency check
  if (idempotencyKey) {
    const dup = await db.query('SELECT * FROM public.department_hand_offs WHERE idempotency_key = $1', [idempotencyKey]);
    if (dup.rows.length) {
      const currTask = (await db.query('SELECT * FROM public.department_tasks WHERE id = $1', [dup.rows[0].task_id])).rows[0];
      return {
        task: currTask,
        handoff: dup.rows[0],
        loopDetected: Boolean(dup.rows[0].is_loop_flagged),
        idempotent: true
      };
    }
  }

  const task = (await db.query('SELECT * FROM public.department_tasks WHERE id = $1 FOR UPDATE', [taskId])).rows[0];
  if (!task) { const err = new Error('Task not found.'); err.statusCode = 404; throw err; }
  if (!canUserActOnTask(user, task)) { const err = new Error('Not authorized to return or transfer another department\'s task.'); err.statusCode = 403; throw err; }
  if (task.status === 'COMPLETED') { const err = new Error('Cannot return a completed task.'); err.statusCode = 409; throw err; }

  const cleanReason = sec.text(reason, 500);
  if (cleanReason.length < 5) {
    const err = new Error('A clear reason (at least 5 characters) is mandatory when returning or transferring a task.');
    err.statusCode = 400;
    throw err;
  }

  const targetDept = await resolveDepartment(db, targetDepartmentId, targetDepartmentName);
  if (!targetDept) {
    const err = new Error('A valid target department_id or target_department_name is required.');
    err.statusCode = 400;
    throw err;
  }
  if (norm(targetDept.department_id) === norm(task.department_id)) {
    const err = new Error('Target department must be different from the current department.');
    err.statusCode = 400;
    throw err;
  }

  const historyRes = await db.query(
    'SELECT * FROM public.department_hand_offs WHERE task_id = $1 ORDER BY created_at ASC, id ASC',
    [task.id]
  );
  const config = await loadLoopConfig(db);
  const loopEval = evaluateHandoffLoop(historyRes.rows, task.department_id, targetDept.department_id, config);

  // 2. LOOP DETECTED -> STOP automatic reassignment, preserve task, escalate for supervisor review!
  if (loopEval.isLoop && user.role !== 'senior') {
    const hoRes = await db.query(
      `INSERT INTO public.department_hand_offs (
        workflow_id, task_id, ticket_id, from_department_id, from_department_name,
        to_department_id, to_department_name, handoff_type, reason,
        actor_user_id, actor_name, is_loop_flagged, idempotency_key
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,'LOOP_BLOCKED',$8,$9,$10,TRUE,$11)
      RETURNING *`,
      [
        task.workflow_id, task.id, task.ticket_id,
        task.department_id, task.department_name,
        targetDept.department_id, targetDept.department_name,
        `${loopEval.reason} (Attempted reason: ${cleanReason})`,
        user.id || null, user.name, idempotencyKey || null
      ]
    );

    const updTask = await db.query(
      `UPDATE public.department_tasks
       SET status = 'ESCALATED', supervisor_review_required = TRUE, escalation_reason = $1, updated_at = NOW()
       WHERE id = $2 RETURNING *`,
      [loopEval.reason, task.id]
    );
    await db.query(
      `UPDATE public.complaint_workflows
       SET status = 'ESCALATED', loop_detected = TRUE, supervisor_review_required = TRUE,
           supervisor_review_reason = $1, updated_at = NOW()
       WHERE id = $2`,
      [loopEval.reason, task.workflow_id]
    );

    await recordWorkflowEvent(db, {
      workflowId: task.workflow_id,
      taskId: task.id,
      ticketId: task.ticket_id,
      eventType: 'HANDOFF_LOOP_DETECTED',
      actorName: user.name,
      details: loopEval.reason,
      metadata: { loopType: loopEval.loopType, from: task.department_id, to: targetDept.department_id, thresholds: config }
    });
    await appendParentTimeline(db, task.ticket_id, `Hand-off loop stopped on [${task.task_code}] (${task.department_name} ↔ ${targetDept.department_name}). Flagged for supervisor review.`);
    await run.appendAudit(db, `user:${user.id}`, 'HANDOFF_LOOP_DETECTED', `${task.ticket_id}:${task.task_code}`);

    const seniorIds = await findUserIdsForNotification(db, { includeSeniors: true });
    await notifyUsers(db, {
      userIds: seniorIds,
      ticketId: task.ticket_id,
      message: `Loop Alert: Circular hand-off detected on task [${task.task_code}] (${task.department_name} ↔ ${targetDept.department_name}) for complaint ${task.ticket_id}. Supervisor intervention required.`,
      dedupeKey: `wf:${task.workflow_id}:task:${task.id}:loop:${loopEval.loopType}`
    });

    return {
      task: updTask.rows[0],
      handoff: hoRes.rows[0],
      loopDetected: true,
      loopType: loopEval.loopType,
      message: loopEval.reason,
      idempotent: false
    };
  }

  // 3. LEGITIMATE RETURN / TRANSFER (or Senior Supervisor Override)
  const targetOfficer = resolveOfficer(null, null, targetDept.department_name, targetDept.department_id);
  const effectiveType = user.role === 'senior' && task.supervisor_review_required
    ? 'SUPERVISOR_OVERRIDE'
    : (handoffType === 'TRANSFER' ? 'TRANSFER' : 'RETURN');

  const hoRes = await db.query(
    `INSERT INTO public.department_hand_offs (
      workflow_id, task_id, ticket_id, from_department_id, from_department_name,
      to_department_id, to_department_name, handoff_type, reason,
      actor_user_id, actor_name, is_loop_flagged, idempotency_key
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,FALSE,$12)
    RETURNING *`,
    [
      task.workflow_id, task.id, task.ticket_id,
      task.department_id, task.department_name,
      targetDept.department_id, targetDept.department_name,
      effectiveType, cleanReason,
      user.id || null, user.name, idempotencyKey || null
    ]
  );

  // IMPORTANT: Do NOT silently extend deadline on hand-off! Record hand-off note in deadline_history.
  const hist = Array.isArray(task.deadline_history) ? [...task.deadline_history] : [];
  hist.push({
    at: nowDate.toISOString(),
    previousDueAt: task.due_at ? new Date(task.due_at).toISOString() : null,
    newDueAt: task.due_at ? new Date(task.due_at).toISOString() : null,
    reason: `${effectiveType} from ${task.department_name} to ${targetDept.department_name} (deadline preserved): ${cleanReason}`
  });

  const nextStatus = targetOfficer.officer_name ? 'ASSIGNED' : 'READY';
  const updTask = await db.query(
    `UPDATE public.department_tasks
     SET department_id = $1, department_name = $2,
         assigned_officer_id = $3, assigned_officer_name = $4,
         status = $5,
         return_count = return_count + CASE WHEN $6 = 'RETURN' THEN 1 ELSE 0 END,
         handoff_count = handoff_count + 1,
         supervisor_review_required = CASE WHEN $6 = 'SUPERVISOR_OVERRIDE' THEN FALSE ELSE supervisor_review_required END,
         deadline_history = $7::jsonb,
         updated_at = NOW()
     WHERE id = $8 RETURNING *`,
    [
      targetDept.department_id, targetDept.department_name,
      targetOfficer.officer_id, targetOfficer.officer_name,
      nextStatus, effectiveType, JSON.stringify(hist), task.id
    ]
  );

  if (effectiveType === 'SUPERVISOR_OVERRIDE') {
    await db.query(
      `UPDATE public.complaint_workflows SET status = 'ACTIVE', supervisor_review_required = FALSE, updated_at = NOW() WHERE id = $1`,
      [task.workflow_id]
    );
  }

  await recordWorkflowEvent(db, {
    workflowId: task.workflow_id,
    taskId: task.id,
    ticketId: task.ticket_id,
    eventType: effectiveType === 'RETURN' ? 'TASK_RETURNED' : 'TASK_TRANSFERRED',
    actorName: user.name,
    details: `${task.department_name} → ${targetDept.department_name} (${effectiveType}): ${cleanReason}`
  });
  await appendParentTimeline(db, task.ticket_id, `Task [${task.task_code}] handed off from ${task.department_name} to ${targetDept.department_name}: ${cleanReason}`);

  const targetIds = await findUserIdsForNotification(db, { officerId: targetOfficer.officer_id, officerName: targetOfficer.officer_name });
  await notifyUsers(db, {
    userIds: targetIds,
    ticketId: task.ticket_id,
    message: `Task [${task.task_code}] (${effectiveType.toLowerCase()}) sent from ${task.department_name} to ${targetDept.department_name} on ${task.ticket_id}: ${cleanReason}`,
    dedupeKey: `wf:${task.workflow_id}:task:${task.id}:ho:${hoRes.rows[0].id}`
  });

  return {
    task: updTask.rows[0],
    handoff: hoRes.rows[0],
    loopDetected: false,
    idempotent: false
  };
}

/**
 * Escalate a stuck workflow directly to senior supervisors.
 */
async function escalateWorkflow(db, workflowId, user, reason = '') {
  const wf = (await db.query('SELECT * FROM public.complaint_workflows WHERE id = $1 FOR UPDATE', [workflowId])).rows[0];
  if (!wf) { const err = new Error('Workflow not found.'); err.statusCode = 404; throw err; }
  const cleanReason = sec.text(reason || 'Manual escalation for supervisor intervention', 400);

  const upd = await db.query(
    `UPDATE public.complaint_workflows
     SET status = 'ESCALATED', supervisor_review_required = TRUE, supervisor_review_reason = $1, updated_at = NOW()
     WHERE id = $2 RETURNING *`,
    [cleanReason, workflowId]
  );

  await recordWorkflowEvent(db, {
    workflowId,
    ticketId: wf.ticket_id,
    eventType: 'WORKFLOW_ESCALATED',
    actorName: user.name,
    details: `Workflow escalated to supervisor by ${user.name}: ${cleanReason}`
  });
  await appendParentTimeline(db, wf.ticket_id, `Multi-department workflow escalated for supervisor intervention: ${cleanReason}`);
  await run.appendAudit(db, `user:${user.id}`, 'WORKFLOW_ESCALATED', `${wf.ticket_id}:${workflowId}`);

  const seniorIds = await findUserIdsForNotification(db, { includeSeniors: true });
  await notifyUsers(db, {
    userIds: seniorIds,
    ticketId: wf.ticket_id,
    message: `Supervisor intervention required for workflow on complaint ${wf.ticket_id}: ${cleanReason}`,
    dedupeKey: `wf:${workflowId}:escalated:${upd.rows[0].updated_at.toISOString().slice(0, 16)}`
  });

  return hydrateWorkflow(db, upd.rows[0]);
}

/**
 * Check if a parent ticket has an active workflow with incomplete tasks.
 * Used by server.js to prevent premature parent complaint resolution.
 */
async function getIncompleteWorkflowTasks(db, ticketId) {
  const r = await db.query(
    `SELECT dt.task_code, dt.department_name, dt.status
     FROM public.complaint_workflows cw
     JOIN public.department_tasks dt ON dt.workflow_id = cw.id
     WHERE cw.ticket_id = $1 AND dt.status <> 'COMPLETED'
     ORDER BY dt.id ASC`,
    [ticketId]
  );
  return r.rows;
}

module.exports = {
  TASK_STATUSES,
  DEFAULT_LOOP_CONFIG,
  OFFICER_DEPARTMENTS,
  resolveDepartment,
  resolveOfficer,
  canUserActOnTask,
  detectDependencyCycle,
  loadLoopConfig,
  evaluateHandoffLoop,
  notifyUsers,
  getWorkflowById,
  getWorkflowByTicketId,
  createWorkflow,
  addTaskToWorkflow,
  addDependency,
  acceptTask,
  updateTaskProgress,
  completeTask,
  verifyTaskCompletion,
  returnOrTransferTask,
  escalateWorkflow,
  getIncompleteWorkflowTasks
};
