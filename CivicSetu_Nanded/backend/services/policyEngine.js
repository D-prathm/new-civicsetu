/**
 * CivicSetu Extension 01 — Live Policy and Schema Engine
 *
 * Responsibilities:
 *  1. Parse UTF-8 (with BOM) CSVs strictly by header name (IDs as strings, never row numbers).
 *  2. Validate all 4 configuration CSVs together atomically:
 *     - department_directory.csv
 *     - grievance_category_master.csv
 *     - local_rules.csv
 *     - fields.csv
 *     Rejects duplicate keys, unknown department/field references, nonpositive SLAs,
 *     invalid types/booleans/ranges/evidence_mode/escalation_hours, and unsafe auto-closure
 *     of protected (sensitive or identity_hiding) categories.
 *  3. Evaluate any complaint (NEW or OPEN) against an active snapshot:
 *     - Master category defaults -> exact (category_id, taluka) local_rules override
 *     - Effective department & duty officer lookup
 *     - Due date = original submission date + effective SLA in calendar days
 *     - Human review = sensitive || identity_hiding || !auto_resolution_allowed || local.require_review
 *     - Identity protection = sensitive || identity_hiding
 *     - Dynamic answers_json validation (text, integer a..b, boolean, enum)
 *     - Evidence mode (V2 original / V3+ before_after | officer_note)
 *     - Escalation windows (default 24|12, V4 supervisor|senior)
 *  4. Transactional activation, idempotent repeat-import protection, open-case re-evaluation
 *     (preserving original dates, IDs, history, previous deadlines, and completed tickets),
 *     and single-trigger escalation progression.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_ESCALATION_HOURS = '24|12';
const VALID_FIELD_TYPES = new Set(['text', 'integer', 'boolean', 'enum']);
const VALID_EVIDENCE_MODES = new Set(['', 'before_after', 'officer_note']);
const CLOSED_STATUSES = new Set(['Verified Fixed', 'Resolved']);

// ---------------------------------------------------------------------------
// 1. RFC-4180 Compliant UTF-8 BOM CSV Parser (Header-based, String IDs)
// ---------------------------------------------------------------------------
function stripBom(text) {
  const s = String(text ?? '');
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

function parseCsvRows(csvText) {
  const input = stripBom(csvText);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ''));
}

function parseCsv(csvText) {
  const rawRows = parseCsvRows(csvText);
  if (!rawRows.length) return { headers: [], rows: [] };
  const headers = rawRows[0].map((h) => h.trim());
  const rows = [];
  for (let i = 1; i < rawRows.length; i++) {
    const values = rawRows[i];
    const obj = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = values[c] !== undefined ? String(values[c]).trim() : '';
    }
    rows.push({ _rowNumber: i + 1, data: obj }); // CSV 1-based line number (header = row 1)
  }
  return { headers, rows };
}

function parseCsvBool(val) {
  if (val === 'True') return { ok: true, value: true };
  if (val === 'False') return { ok: true, value: false };
  return { ok: false, value: null };
}

function parsePosInt(val) {
  if (!/^-?\d+$/.test(String(val ?? '').trim())) return { ok: false, value: null };
  const n = Number(val);
  if (!Number.isSafeInteger(n) || n <= 0) return { ok: false, value: n };
  return { ok: true, value: n };
}

function parseEscalationHours(val) {
  const raw = String(val ?? '').trim();
  if (!raw) return { ok: true, value: DEFAULT_ESCALATION_HOURS, supervisor: 24, senior: 12 };
  const parts = raw.split('|');
  if (parts.length !== 2) return { ok: false };
  const sup = parsePosInt(parts[0]);
  const sen = parsePosInt(parts[1]);
  if (!sup.ok || !sen.ok) return { ok: false };
  return { ok: true, value: `${sup.value}|${sen.value}`, supervisor: sup.value, senior: sen.value };
}

function computeSnapshotHash({ departmentsCsv, masterCsv, localRulesCsv, fieldsCsv }) {
  return crypto
    .createHash('sha256')
    .update(
      [
        stripBom(departmentsCsv || '').trim(),
        stripBom(masterCsv || '').trim(),
        stripBom(localRulesCsv || '').trim(),
        stripBom(fieldsCsv || '').trim()
      ].join('\n---SNAP---\n')
    )
    .digest('hex');
}

// ---------------------------------------------------------------------------
// 2. Strict Atomic Validator for All 4 Configuration CSVs Together
// ---------------------------------------------------------------------------
function validatePolicySnapshot({ versionName, departmentsCsv, masterCsv, localRulesCsv, fieldsCsv }) {
  const errors = [];
  const addErr = (file, row, code, cause) => {
    errors.push({ file, row, code, cause });
  };

  if (!versionName || !String(versionName).trim()) {
    addErr('snapshot', 0, 'MISSING_VERSION', 'Policy version name is required.');
  }

  // ---- A. department_directory.csv ----
  const deptParsed = parseCsv(departmentsCsv || '');
  const reqDeptCols = ['department_id', 'department_name', 'mock_webhook_id'];
  for (const col of reqDeptCols) {
    if (!deptParsed.headers.includes(col)) {
      addErr('department_directory.csv', 1, 'MISSING_HEADER', `Missing required column "${col}".`);
    }
  }
  const departments = new Map();
  for (const { _rowNumber: rowNum, data: r } of deptParsed.rows) {
    const id = String(r.department_id || '').trim();
    if (!id) {
      addErr('department_directory.csv', rowNum, 'MISSING_KEY', 'department_id is empty.');
      continue;
    }
    if (departments.has(id)) {
      addErr(
        'department_directory.csv',
        rowNum,
        'DUPLICATE_KEY',
        `Duplicate department_id "${id}" (first seen on row ${departments.get(id)._row}).`
      );
      continue;
    }
    if (!r.department_name) {
      addErr('department_directory.csv', rowNum, 'MISSING_VALUE', `department_name is empty for "${id}".`);
    }
    const realContact = r.is_real_contact === '' ? { ok: true, value: false } : parseCsvBool(r.is_real_contact);
    if (!realContact.ok) {
      addErr('department_directory.csv', rowNum, 'INVALID_BOOLEAN', `Invalid is_real_contact "${r.is_real_contact}" for "${id}". Expected True/False.`);
    }
    departments.set(id, {
      _row: rowNum,
      department_id: id,
      department_name: r.department_name,
      service_scope: r.service_scope || '',
      jurisdiction_type: r.jurisdiction_type || '',
      jurisdiction_mapping: r.jurisdiction_mapping || '',
      contact_email_demo: r.contact_email_demo || '',
      contact_channel: r.contact_channel || '',
      mock_webhook_id: r.mock_webhook_id || '',
      is_real_contact: Boolean(realContact.value),
      notes: r.notes || ''
    });
  }

  // ---- B. fields.csv ----
  const fieldsParsed = parseCsv(fieldsCsv || '');
  const fields = new Map();
  if (fieldsParsed.rows.length > 0) {
    for (const col of ['field_id', 'prompt', 'type', 'constraint']) {
      if (!fieldsParsed.headers.includes(col)) {
        addErr('fields.csv', 1, 'MISSING_HEADER', `Missing required column "${col}".`);
      }
    }
  }
  for (const { _rowNumber: rowNum, data: r } of fieldsParsed.rows) {
    const id = String(r.field_id || '').trim();
    if (!id) {
      addErr('fields.csv', rowNum, 'MISSING_KEY', 'field_id is empty.');
      continue;
    }
    if (fields.has(id)) {
      addErr('fields.csv', rowNum, 'DUPLICATE_KEY', `Duplicate field_id "${id}" (first seen on row ${fields.get(id)._row}).`);
      continue;
    }
    const ftype = String(r.type || '').trim();
    if (!VALID_FIELD_TYPES.has(ftype)) {
      addErr('fields.csv', rowNum, 'INVALID_TYPE', `Invalid field type "${ftype}" for field "${id}".`);
      continue;
    }
    const constraint = String(r.constraint || '').trim();
    if (ftype === 'integer') {
      const m = /^(-?\d+)\.\.(-?\d+)$/.exec(constraint);
      if (!m || Number(m[1]) > Number(m[2])) {
        addErr('fields.csv', rowNum, 'INVALID_CONSTRAINT', `Invalid integer range "${constraint}" for field "${id}". Expected a..b with a <= b.`);
      }
    } else if (ftype === 'enum') {
      const choices = constraint.split('|').map((s) => s.trim()).filter(Boolean);
      if (choices.length === 0) {
        addErr('fields.csv', rowNum, 'INVALID_CONSTRAINT', `Enum field "${id}" must define at least one choice separated by |.`);
      }
    }
    fields.set(id, {
      _row: rowNum,
      field_id: id,
      prompt: r.prompt || id,
      field_type: ftype,
      constraint_rule: constraint
    });
  }

  // ---- C. grievance_category_master.csv ----
  const masterParsed = parseCsv(masterCsv || '');
  const reqMasterCols = [
    'category_id',
    'category',
    'subcategory',
    'responsible_department_id',
    'responsible_department',
    'default_assignee',
    'sla_days',
    'sensitive',
    'identity_hiding',
    'default_priority',
    'auto_resolution_allowed'
  ];
  for (const col of reqMasterCols) {
    if (!masterParsed.headers.includes(col)) {
      addErr('grievance_category_master.csv', 1, 'MISSING_HEADER', `Missing required column "${col}".`);
    }
  }
  const hasEvidenceCol = masterParsed.headers.includes('evidence_mode');
  const hasEscalationCol = masterParsed.headers.includes('escalation_hours');
  const categories = new Map();

  for (const { _rowNumber: rowNum, data: r } of masterParsed.rows) {
    const cid = String(r.category_id || '').trim();
    if (!cid) {
      addErr('grievance_category_master.csv', rowNum, 'MISSING_KEY', 'category_id is empty.');
      continue;
    }
    if (categories.has(cid)) {
      addErr(
        'grievance_category_master.csv',
        rowNum,
        'DUPLICATE_KEY',
        `Duplicate category_id "${cid}" (first seen on row ${categories.get(cid)._row}).`
      );
      continue;
    }

    const deptId = String(r.responsible_department_id || '').trim();
    if (!departments.has(deptId)) {
      addErr(
        'grievance_category_master.csv',
        rowNum,
        'UNKNOWN_DEPARTMENT',
        `Category "${cid}" references unknown responsible_department_id "${deptId}".`
      );
    }

    const sla = parsePosInt(r.sla_days);
    if (!sla.ok) {
      addErr(
        'grievance_category_master.csv',
        rowNum,
        'NONPOSITIVE_SLA',
        `Category "${cid}" has invalid or non-positive sla_days "${r.sla_days}".`
      );
    }

    const sens = parseCsvBool(r.sensitive);
    const hide = parseCsvBool(r.identity_hiding);
    const autoRes = parseCsvBool(r.auto_resolution_allowed);
    if (!sens.ok) addErr('grievance_category_master.csv', rowNum, 'INVALID_BOOLEAN', `Invalid sensitive="${r.sensitive}" for "${cid}".`);
    if (!hide.ok) addErr('grievance_category_master.csv', rowNum, 'INVALID_BOOLEAN', `Invalid identity_hiding="${r.identity_hiding}" for "${cid}".`);
    if (!autoRes.ok) addErr('grievance_category_master.csv', rowNum, 'INVALID_BOOLEAN', `Invalid auto_resolution_allowed="${r.auto_resolution_allowed}" for "${cid}".`);

    // Safety rule: protected categories can NEVER allow automatic closure
    if ((sens.value || hide.value) && autoRes.value) {
      addErr(
        'grievance_category_master.csv',
        rowNum,
        'UNSAFE_CLOSURE',
        `Protected category "${cid}" (sensitive=${sens.value}, identity_hiding=${hide.value}) cannot have auto_resolution_allowed=True.`
      );
    }

    const reqFieldList = String(r.required_fields || '')
      .split('|')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const fid of reqFieldList) {
      if (!fields.has(fid)) {
        addErr(
          'grievance_category_master.csv',
          rowNum,
          'UNKNOWN_FIELD',
          `Category "${cid}" references unknown required field "${fid}" not found in fields.csv.`
        );
      }
    }

    const evidenceMode = hasEvidenceCol ? String(r.evidence_mode || '').trim() : '';
    if (!VALID_EVIDENCE_MODES.has(evidenceMode)) {
      addErr(
        'grievance_category_master.csv',
        rowNum,
        'INVALID_EVIDENCE_MODE',
        `Category "${cid}" has invalid evidence_mode "${evidenceMode}". Expected before_after or officer_note.`
      );
    }

    const escParsed = parseEscalationHours(hasEscalationCol ? r.escalation_hours : '');
    if (!escParsed.ok) {
      addErr(
        'grievance_category_master.csv',
        rowNum,
        'INVALID_ESCALATION_HOURS',
        `Category "${cid}" has invalid escalation_hours "${r.escalation_hours}". Expected supervisor|senior positive integers.`
      );
    }

    categories.set(cid, {
      _row: rowNum,
      category_id: cid,
      category: r.category,
      subcategory: r.subcategory,
      responsible_department_id: deptId,
      responsible_department: r.responsible_department,
      default_assignee: r.default_assignee,
      sla_days: sla.value || 1,
      sensitive: Boolean(sens.value),
      identity_hiding: Boolean(hide.value),
      default_priority: String(r.default_priority || 'MEDIUM').toUpperCase(),
      auto_resolution_allowed: Boolean(autoRes.value),
      policy_note: r.policy_note || '',
      required_fields: reqFieldList.join('|'),
      evidence_mode: evidenceMode,
      escalation_hours: escParsed.ok ? escParsed.value : DEFAULT_ESCALATION_HOURS
    });
  }

  // ---- D. local_rules.csv ----
  const localParsed = parseCsv(localRulesCsv || '');
  const localRules = new Map();
  if (localParsed.rows.length > 0) {
    for (const col of ['category_id', 'taluka', 'department_id', 'sla_days', 'require_review']) {
      if (!localParsed.headers.includes(col)) {
        addErr('local_rules.csv', 1, 'MISSING_HEADER', `Missing required column "${col}".`);
      }
    }
  }
  for (const { _rowNumber: rowNum, data: r } of localParsed.rows) {
    const cid = String(r.category_id || '').trim();
    const taluka = String(r.taluka || '').trim();
    const key = `${cid}::${taluka.toLowerCase()}`;
    if (!cid || !taluka) {
      addErr('local_rules.csv', rowNum, 'MISSING_KEY', 'local_rules row must include both category_id and taluka.');
      continue;
    }
    if (localRules.has(key)) {
      addErr(
        'local_rules.csv',
        rowNum,
        'DUPLICATE_KEY',
        `Duplicate local rule for (${cid}, ${taluka}) (first seen on row ${localRules.get(key)._row}).`
      );
      continue;
    }
    if (!categories.has(cid)) {
      addErr('local_rules.csv', rowNum, 'UNKNOWN_CATEGORY', `Local rule references unknown category_id "${cid}".`);
    }
    const deptId = String(r.department_id || '').trim();
    if (!departments.has(deptId)) {
      addErr('local_rules.csv', rowNum, 'UNKNOWN_DEPARTMENT', `Local rule for (${cid}, ${taluka}) references unknown department_id "${deptId}".`);
    }
    const sla = parsePosInt(r.sla_days);
    if (!sla.ok) {
      addErr('local_rules.csv', rowNum, 'NONPOSITIVE_SLA', `Local rule for (${cid}, ${taluka}) has invalid sla_days "${r.sla_days}".`);
    }
    const reqRev = parseCsvBool(r.require_review);
    if (!reqRev.ok) {
      addErr('local_rules.csv', rowNum, 'INVALID_BOOLEAN', `Local rule for (${cid}, ${taluka}) has invalid require_review="${r.require_review}".`);
    }
    localRules.set(key, {
      _row: rowNum,
      category_id: cid,
      taluka,
      department_id: deptId,
      sla_days: sla.value || 1,
      require_review: Boolean(reqRev.value)
    });
  }

  return {
    valid: errors.length === 0,
    errors,
    snapshotHash: computeSnapshotHash({ departmentsCsv, masterCsv, localRulesCsv, fieldsCsv }),
    parsed: {
      versionName: String(versionName || '').trim(),
      departments: Array.from(departments.values()),
      categories: Array.from(categories.values()),
      localRules: Array.from(localRules.values()),
      fields: Array.from(fields.values())
    }
  };
}

// ---------------------------------------------------------------------------
// 3. Dynamic Field Validation & Case Evaluation Engine
// ---------------------------------------------------------------------------
function validateFieldValue(fieldDef, value) {
  if (value === undefined || value === null) return { ok: false, reason: 'missing' };
  const t = fieldDef.field_type;
  if (t === 'text') {
    if (typeof value !== 'string' || value.trim().length === 0) {
      return { ok: false, reason: 'must be non-empty text' };
    }
    return { ok: true };
  }
  if (t === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      return { ok: false, reason: 'must be a whole JSON integer' };
    }
    const m = /^(-?\d+)\.\.(-?\d+)$/.exec(fieldDef.constraint_rule || '');
    if (m) {
      const min = Number(m[1]);
      const max = Number(m[2]);
      if (value < min || value > max) {
        return { ok: false, reason: `must be between ${min} and ${max}` };
      }
    }
    return { ok: true };
  }
  if (t === 'boolean') {
    if (typeof value !== 'boolean') {
      return { ok: false, reason: 'must be true or false' };
    }
    return { ok: true };
  }
  if (t === 'enum') {
    const choices = (fieldDef.constraint_rule || '').split('|').map((s) => s.trim()).filter(Boolean);
    if (typeof value !== 'string' || !choices.includes(value)) {
      return { ok: false, reason: `must be one of: ${choices.join(', ')}` };
    }
    return { ok: true };
  }
  return { ok: false, reason: 'unsupported field type' };
}

function addCalendarDaysIso(dateInput, days) {
  // Supports YYYY-MM-DD strings (exact calendar date math) or Date/epoch timestamps
  if (typeof dateInput === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateInput.trim())) {
    const [y, m, d] = dateInput.trim().split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + Number(days)));
    return {
      dueDateStr: dt.toISOString().slice(0, 10),
      dueAtIso: dt.toISOString()
    };
  }
  const base = dateInput instanceof Date ? new Date(dateInput.getTime()) : new Date(dateInput);
  const dt = new Date(base.getTime() + Number(days) * 24 * 60 * 60 * 1000);
  return {
    dueDateStr: dt.toISOString().slice(0, 10),
    dueAtIso: dt.toISOString()
  };
}

function buildSnapshotIndex(snapshot) {
  const deptMap = new Map();
  for (const d of snapshot.departments || []) deptMap.set(d.department_id, d);

  const catMap = new Map();
  for (const c of snapshot.categories || []) catMap.set(c.category_id, c);

  const localMap = new Map();
  for (const r of snapshot.localRules || []) {
    localMap.set(`${r.category_id}::${String(r.taluka || '').toLowerCase()}`, r);
  }

  const fieldMap = new Map();
  for (const f of snapshot.fields || []) fieldMap.set(f.field_id, f);

  return {
    versionName: snapshot.versionName || snapshot.version_name,
    isReconstructed: Boolean(snapshot.isReconstructed || snapshot.is_reconstructed),
    deptMap,
    catMap,
    localMap,
    fieldMap
  };
}

function evaluateCaseAgainstSnapshot(index, input) {
  const cid = String(input.category_id || '').trim();
  const taluka = String(input.taluka || '').trim();
  const cat = index.catMap.get(cid);
  if (!cat) {
    return { ok: false, error: `Unknown category_id "${cid}" in policy ${index.versionName}.` };
  }

  // Exact (category_id, taluka) match in local_rules overrides department & SLA
  const local = index.localMap.get(`${cid}::${taluka.toLowerCase()}`) || null;
  const effectiveDeptId = local ? local.department_id : cat.responsible_department_id;
  const deptRow = index.deptMap.get(effectiveDeptId);
  if (!deptRow) {
    return { ok: false, error: `Invalid department_id "${effectiveDeptId}" not found in department_directory for policy ${index.versionName}.` };
  }
  const effectiveDeptName = deptRow.department_name;
  const effectiveDutyOfficer = local
    ? `${effectiveDeptName} - Duty Officer (Demo)`
    : cat.default_assignee || `${effectiveDeptName} - Duty Officer (Demo)`;
  const effectiveSlaDays = local ? Number(local.sla_days) : Number(cat.sla_days);

  // Master safety rules can NEVER be downgraded by local_rules.require_review=False
  const identityProtected = Boolean(cat.sensitive || cat.identity_hiding);
  const masterRequiresReview = Boolean(cat.sensitive || cat.identity_hiding || !cat.auto_resolution_allowed);
  const requiresHumanReview = Boolean(masterRequiresReview || (local && local.require_review));

  // Parse and validate answers_json
  let answers = {};
  if (typeof input.answers_json === 'string') {
    try {
      const parsed = JSON.parse(input.answers_json || '{}');
      answers = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      answers = {};
    }
  } else if (input.answers_json && typeof input.answers_json === 'object' && !Array.isArray(input.answers_json)) {
    answers = input.answers_json;
  }

  const requiredFieldIds = String(cat.required_fields || '')
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);

  const missingFields = [];
  const invalidFields = [];
  const requiredFieldDetails = [];

  for (const fid of requiredFieldIds) {
    const fdef = index.fieldMap.get(fid);
    if (!fdef) continue;
    requiredFieldDetails.push({
      field_id: fdef.field_id,
      prompt: fdef.prompt,
      type: fdef.field_type,
      constraint: fdef.constraint_rule
    });
    if (!(fid in answers) || answers[fid] === undefined || answers[fid] === null || (typeof answers[fid] === 'string' && answers[fid].trim() === '')) {
      missingFields.push(fid);
    } else {
      const check = validateFieldValue(fdef, answers[fid]);
      if (!check.ok) {
        invalidFields.push({ field_id: fid, reason: check.reason });
      }
    }
  }

  const submittedOn = input.submitted_on || new Date().toISOString().slice(0, 10);
  const { dueDateStr, dueAtIso } = addCalendarDaysIso(submittedOn, effectiveSlaDays);
  const esc = parseEscalationHours(cat.escalation_hours);

  const priorityMap = { CRITICAL: 'Critical', HIGH: 'High', MEDIUM: 'Medium', LOW: 'Low' };
  const normalizedPriority = priorityMap[String(cat.default_priority || 'MEDIUM').toUpperCase()] || 'Medium';

  const demoNowStr = input.reference_date || null;
  const isOverdue = demoNowStr ? dueDateStr < demoNowStr : new Date(dueAtIso).getTime() < Date.now();

  return {
    ok: true,
    policy_version: index.versionName,
    category_id: cid,
    category: cat.category,
    subcategory: cat.subcategory,
    taluka,
    matched_local_rule: Boolean(local),
    sla_policy_source: local ? 'local_rule' : 'category_default',
    assignment_policy_source: local ? 'local_rule' : 'category_default',
    department_id: effectiveDeptId,
    department_name: effectiveDeptName,
    mock_webhook_id: deptRow ? deptRow.mock_webhook_id : null,
    duty_officer: effectiveDutyOfficer,
    sla_days: effectiveSlaDays,
    submitted_on: typeof submittedOn === 'string' ? submittedOn : new Date(submittedOn).toISOString().slice(0, 10),
    due_date: dueDateStr,
    due_at: dueAtIso,
    is_overdue: isOverdue,
    default_priority: normalizedPriority,
    requires_human_review: requiresHumanReview,
    identity_protected: identityProtected,
    auto_resolution_allowed: Boolean(cat.auto_resolution_allowed) && !requiresHumanReview,
    required_fields: requiredFieldDetails,
    missing_fields: missingFields,
    invalid_fields: invalidFields,
    needs_followup: missingFields.length > 0 || invalidFields.length > 0,
    evidence_mode: cat.evidence_mode || 'original',
    escalation_hours: esc.value,
    supervisor_hours: esc.supervisor,
    senior_hours: esc.senior
  };
}

// ---------------------------------------------------------------------------
// 4. Reconstructed V1 Baseline (Clearly Labelled, Zero Fabricated History)
// ---------------------------------------------------------------------------
function buildReconstructedV1Csvs(v2DepartmentCsv) {
  // Retain D001-D020 from V2 department_directory.csv (README confirms V2 retains D001-D020 and adds D021-D028)
  let deptLines = [];
  if (v2DepartmentCsv) {
    const raw = parseCsvRows(v2DepartmentCsv);
    if (raw.length > 0) {
      const hdr = raw[0];
      const idIdx = hdr.findIndex((h) => h.trim() === 'department_id');
      deptLines.push(hdr.join(','));
      for (let i = 1; i < raw.length; i++) {
        const id = (raw[i][idIdx] || '').trim();
        const num = Number(id.replace(/^D/, ''));
        if (id.startsWith('D') && num >= 1 && num <= 20) {
          deptLines.push(raw[i].map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(','));
        }
      }
    }
  }
  if (deptLines.length <= 1) {
    deptLines = [
      'department_id,department_name,service_scope,jurisdiction_type,jurisdiction_mapping,contact_email_demo,contact_channel,mock_webhook_id,is_real_contact,notes',
      'D001,Public Works Department,District roads and potholes,District,All Talukas,pwd.demo@nanded.example,Portal,MOCK-WEBHOOK-D001,False,Reconstructed V1 baseline'
    ];
  }

  // Reconstructed V1 master baseline matching Participant Brief Page 1 (C001 -> D001, 5 days, no required_fields)
  const masterCsv = [
    'category_id,category,subcategory,responsible_department_id,responsible_department,default_assignee,sla_days,sensitive,identity_hiding,default_priority,auto_resolution_allowed,policy_note,required_fields',
    'C001,Roads and Infrastructure,Potholes / damaged roads,D001,Public Works Department,Public Works Department - Duty Officer (Demo),5,False,False,HIGH,True,Reconstructed V1 baseline (Participant Brief p.1),',
    'C002,Water Supply,Water pipeline leak / burst,D002,Rural Water Supply Department,Rural Water Supply Department - Duty Officer (Demo),3,False,False,CRITICAL,True,Reconstructed V1 baseline,',
    'C003,Sanitation and Waste,Garbage collection delay,D003,Sanitation and Solid Waste Cell,Sanitation and Solid Waste Cell - Duty Officer (Demo),4,False,False,MEDIUM,True,Reconstructed V1 baseline,',
    'C004,Electricity and Streetlights,Streetlight outage,D004,Electricity Coordination Cell,Electricity Coordination Cell - Duty Officer (Demo),4,False,False,HIGH,True,Reconstructed V1 baseline,'
  ].join('\n');

  const localRulesCsv = 'category_id,taluka,department_id,sla_days,require_review\n';
  const fieldsCsv = 'field_id,prompt,type,constraint\n';

  return {
    versionName: 'V1 (Reconstructed Baseline)',
    isReconstructed: true,
    departmentsCsv: deptLines.join('\n'),
    masterCsv,
    localRulesCsv,
    fieldsCsv
  };
}

// ---------------------------------------------------------------------------
// 5. Database Persistence, Atomic Activation & Open-Case Re-evaluation
// ---------------------------------------------------------------------------
async function loadActiveSnapshotFromDb(db) {
  const verRes = await db.query(
    'SELECT * FROM public.policy_versions WHERE is_active = TRUE ORDER BY activated_at DESC LIMIT 1'
  );
  if (!verRes.rows.length) return null;
  const ver = verRes.rows[0];
  const [depts, cats, rules, flds] = await Promise.all([
    db.query('SELECT * FROM public.policy_departments WHERE version_id = $1 ORDER BY department_id', [ver.id]),
    db.query('SELECT * FROM public.policy_categories WHERE version_id = $1 ORDER BY category_id', [ver.id]),
    db.query('SELECT * FROM public.policy_local_rules WHERE version_id = $1 ORDER BY category_id, taluka', [ver.id]),
    db.query('SELECT * FROM public.policy_fields WHERE version_id = $1 ORDER BY field_id', [ver.id])
  ]);
  return {
    version: ver,
    versionName: ver.version_name,
    isReconstructed: ver.is_reconstructed,
    departments: depts.rows,
    categories: cats.rows,
    localRules: rules.rows,
    fields: flds.rows
  };
}

async function logValidationFailures(pool, versionName, errors, actor) {
  for (const e of errors.slice(0, 20)) {
    await pool.query(
      `INSERT INTO public.policy_validation_logs (version_name, file_name, row_number, error_code, error_cause, actor)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [String(versionName || 'unknown').slice(0, 80), e.file, e.row || null, e.code, e.cause, String(actor || 'system').slice(0, 80)]
    );
  }
}

/**
 * Atomically validates and activates a 4-CSV policy snapshot inside a DB transaction.
 * - Rejects completely on any validation error (previous active version stays untouched).
 * - Idempotent: if the exact same (versionName, snapshotHash) is already active, returns
 *   { alreadyActive: true } without duplicating work orders, history, or timeline entries.
 * - Re-evaluates all open/overdue tickets with a category_id while preserving original
 *   submission date, ID, history, previous deadlines, and leaving completed tickets untouched.
 */
async function activatePolicySnapshot(pool, payload, actor = 'system', auditFn = null) {
  const {
    versionName,
    departmentsCsv,
    masterCsv,
    localRulesCsv,
    fieldsCsv,
    isReconstructed = false,
    sourceLabel = 'upload'
  } = payload;

  // Step 1: Validate all 4 CSVs together BEFORE opening a write transaction
  const validation = validatePolicySnapshot({ versionName, departmentsCsv, masterCsv, localRulesCsv, fieldsCsv });
  if (!validation.valid) {
    await logValidationFailures(pool, versionName, validation.errors, actor).catch(() => {});
    return {
      ok: false,
      statusCode: 400,
      error: `Policy "${versionName}" rejected (${validation.errors.length} validation error${validation.errors.length > 1 ? 's' : ''}). Previous active policy remains unchanged.`,
      validationErrors: validation.errors
    };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize activations so two concurrent admins cannot race
    await client.query('SELECT pg_advisory_xact_lock(814009)');

    const current = (await client.query('SELECT * FROM public.policy_versions WHERE is_active = TRUE LIMIT 1')).rows[0];
    if (current && current.version_name === validation.parsed.versionName && current.snapshot_hash === validation.snapshotHash) {
      await client.query('COMMIT');
      return {
        ok: true,
        alreadyActive: true,
        version: current,
        reevaluatedCount: 0,
        changes: [],
        message: `Policy "${current.version_name}" is already active. Repeat import ignored safely (no duplicate work orders created).`
      };
    }

    // Deactivate previous active version
    await client.query('UPDATE public.policy_versions SET is_active = FALSE WHERE is_active = TRUE');

    const counts = {
      departments: validation.parsed.departments.length,
      categories: validation.parsed.categories.length,
      localRules: validation.parsed.localRules.length,
      fields: validation.parsed.fields.length
    };

    const verIns = await client.query(
      `INSERT INTO public.policy_versions (version_name, snapshot_hash, is_active, is_reconstructed, source_label, activated_by, counts_json)
       VALUES ($1, $2, TRUE, $3, $4, $5, $6::jsonb)
       RETURNING *`,
      [validation.parsed.versionName, validation.snapshotHash, Boolean(isReconstructed), sourceLabel, actor, JSON.stringify(counts)]
    );
    const newVersion = verIns.rows[0];

    for (const d of validation.parsed.departments) {
      await client.query(
        `INSERT INTO public.policy_departments
         (version_id, department_id, department_name, service_scope, jurisdiction_type, jurisdiction_mapping, contact_email_demo, contact_channel, mock_webhook_id, is_real_contact, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [newVersion.id, d.department_id, d.department_name, d.service_scope, d.jurisdiction_type, d.jurisdiction_mapping, d.contact_email_demo, d.contact_channel, d.mock_webhook_id, d.is_real_contact, d.notes]
      );
    }

    for (const c of validation.parsed.categories) {
      await client.query(
        `INSERT INTO public.policy_categories
         (version_id, category_id, category, subcategory, responsible_department_id, responsible_department, default_assignee, sla_days, sensitive, identity_hiding, default_priority, auto_resolution_allowed, policy_note, required_fields, evidence_mode, escalation_hours)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [newVersion.id, c.category_id, c.category, c.subcategory, c.responsible_department_id, c.responsible_department, c.default_assignee, c.sla_days, c.sensitive, c.identity_hiding, c.default_priority, c.auto_resolution_allowed, c.policy_note, c.required_fields, c.evidence_mode, c.escalation_hours]
      );
    }

    for (const r of validation.parsed.localRules) {
      await client.query(
        `INSERT INTO public.policy_local_rules (version_id, category_id, taluka, department_id, sla_days, require_review)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [newVersion.id, r.category_id, r.taluka, r.department_id, r.sla_days, r.require_review]
      );
    }

    for (const f of validation.parsed.fields) {
      await client.query(
        `INSERT INTO public.policy_fields (version_id, field_id, prompt, field_type, constraint_rule)
         VALUES ($1,$2,$3,$4,$5)`,
        [newVersion.id, f.field_id, f.prompt, f.field_type, f.constraint_rule]
      );
    }

    // Re-evaluate all OPEN / OVERDUE tickets with category_id (never touch completed history)
    const index = buildSnapshotIndex({
      versionName: newVersion.version_name,
      isReconstructed,
      departments: validation.parsed.departments,
      categories: validation.parsed.categories,
      localRules: validation.parsed.localRules,
      fields: validation.parsed.fields
    });

    const openTickets = (
      await client.query(
        `SELECT * FROM public.tickets
         WHERE archived_at IS NULL
           AND status NOT IN ('Verified Fixed', 'Resolved')
           AND category_id IS NOT NULL
         FOR UPDATE`
      )
    ).rows;

    const changes = [];
    for (const t of openTickets) {
      const submittedIso = t.created_at ? new Date(t.created_at).toISOString().slice(0, 10) : new Date(Number(t.created_at_epoch) * 1000).toISOString().slice(0, 10);
      const ev = evaluateCaseAgainstSnapshot(index, {
        category_id: t.category_id,
        taluka: t.taluka || 'Nanded',
        submitted_on: submittedIso,
        answers_json: t.answers_json || {}
      });
      if (!ev.ok) continue;

      const newSlaSec = ev.sla_days * 86400;
      const noteParts = [`Policy ${newVersion.version_name} activated`];
      if (t.department !== ev.department_name) noteParts.push(`dept: ${t.department} -> ${ev.department_name}`);
      if (t.due_at && new Date(t.due_at).toISOString().slice(0, 10) !== ev.due_date) {
        noteParts.push(`due: ${new Date(t.due_at).toISOString().slice(0, 10)} -> ${ev.due_date}`);
      } else {
        noteParts.push(`due: ${ev.due_date} (${ev.sla_days}d SLA)`);
      }
      if (ev.missing_fields.length) noteParts.push(`missing fields: ${ev.missing_fields.join(', ')}`);
      if (ev.requires_human_review) noteParts.push('human review required');

      const timelineNote = noteParts.join(' | ');
      const updatedTimeline = [...(Array.isArray(t.timeline) ? t.timeline : []), ['Just now', timelineNote]];

      // Preserve original created_at, created_at_epoch, complaint_id, and earlier decisions
      await client.query(
        `UPDATE public.tickets
         SET policy_version = $2,
             department_id = $3,
             department = $4,
             officer = $5,
             sla_total_sec = $6,
             due_at = $7,
             requires_human_review = $8,
             identity_protected = $9,
             evidence_mode = $10,
             escalation_hours = $11,
             missing_fields = $12::jsonb,
             invalid_fields = $13::jsonb,
             timeline = $14::jsonb,
             updated_at = NOW()
         WHERE id = $1`,
        [
          t.id,
          newVersion.version_name,
          ev.department_id,
          ev.department_name,
          ev.duty_officer,
          newSlaSec,
          ev.due_at,
          ev.requires_human_review,
          ev.identity_protected,
          ev.evidence_mode,
          ev.escalation_hours,
          JSON.stringify(ev.missing_fields),
          JSON.stringify(ev.invalid_fields),
          JSON.stringify(updatedTimeline)
        ]
      );

      await client.query(
        `INSERT INTO public.ticket_policy_history
         (ticket_id, policy_version, event_type, department_id, department_name, duty_officer, sla_days, due_at, requires_human_review, identity_protected, evidence_mode, escalation_hours, missing_fields, invalid_fields, note)
         VALUES ($1,$2,'POLICY_REEVALUATED',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14)`,
        [
          t.id,
          newVersion.version_name,
          ev.department_id,
          ev.department_name,
          ev.duty_officer,
          ev.sla_days,
          ev.due_at,
          ev.requires_human_review,
          ev.identity_protected,
          ev.evidence_mode,
          ev.escalation_hours,
          JSON.stringify(ev.missing_fields),
          JSON.stringify(ev.invalid_fields),
          timelineNote
        ]
      );

      changes.push({
        ticketId: t.complaint_id || t.id,
        categoryId: t.category_id,
        taluka: t.taluka || 'Nanded',
        previousDepartment: t.department,
        newDepartment: ev.department_name,
        previousDueDate: t.due_at ? new Date(t.due_at).toISOString().slice(0, 10) : null,
        newDueDate: ev.due_date,
        requiresHumanReview: ev.requires_human_review,
        missingFields: ev.missing_fields
      });
    }

    if (auditFn) {
      await auditFn(client, actor, 'POLICY_ACTIVATED', `${newVersion.version_name} (${openTickets.length} open cases re-evaluated)`);
    }

    await client.query('COMMIT');
    return {
      ok: true,
      alreadyActive: false,
      previousVersion: current ? current.version_name : null,
      version: newVersion,
      reevaluatedCount: changes.length,
      changes
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// 6. V4 Escalation Progression (Single-Trigger Idempotency, Top-Level Flag)
// ---------------------------------------------------------------------------
async function processEscalationTrigger(db, ticketRow, { triggerKey, triggerType, reason, nowDate = new Date() }) {
  // Check idempotency: never process the same trigger twice
  const existing = await db.query(
    'SELECT * FROM public.ticket_escalation_events WHERE ticket_id = $1 AND trigger_key = $2 LIMIT 1',
    [ticketRow.id, triggerKey]
  );
  if (existing.rows.length) {
    return { alreadyProcessed: true, event: existing.rows[0], ticket: ticketRow };
  }

  const esc = parseEscalationHours(ticketRow.escalation_hours || DEFAULT_ESCALATION_HOURS);
  const currentLevel = Number(ticketRow.level || 0); // 0 = Duty Officer, 1 = Supervisor, 2 = Senior Officer (top)
  const prevDueAt = ticketRow.escalation_due_at || ticketRow.due_at || new Date(Number(ticketRow.created_at_epoch) * 1000 + Number(ticketRow.sla_total_sec || 86400) * 1000);

  let nextLevel = currentLevel;
  let windowHours = null;
  let newDueAt = null;
  let humanIntervention = Boolean(ticketRow.human_intervention_required);
  let timelineMsg = '';

  if (currentLevel === 0) {
    nextLevel = 1;
    windowHours = esc.supervisor;
    newDueAt = new Date(nowDate.getTime() + windowHours * 3600 * 1000);
    timelineMsg = `Escalated to Supervisor (Level 1, ${windowHours}h timer) due to ${triggerType}: ${reason}`;
  } else if (currentLevel === 1) {
    nextLevel = 2;
    windowHours = esc.senior;
    newDueAt = new Date(nowDate.getTime() + windowHours * 3600 * 1000);
    timelineMsg = `Escalated to Senior Officer (Level 2, ${windowHours}h timer) due to ${triggerType}: ${reason}`;
  } else {
    // Already at top level (Senior Officer) -> flag for human intervention
    nextLevel = 2;
    humanIntervention = true;
    newDueAt = prevDueAt;
    timelineMsg = `Top-level deadline missed/disputed — flagged for immediate human intervention (${reason})`;
  }

  const updatedTimeline = [...(Array.isArray(ticketRow.timeline) ? ticketRow.timeline : []), ['Just now', timelineMsg]];

  const insEvt = await db.query(
    `INSERT INTO public.ticket_escalation_events
     (ticket_id, trigger_key, trigger_type, from_level, to_level, window_hours, previous_due_at, new_due_at, human_intervention_flagged, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     RETURNING *`,
    [ticketRow.id, triggerKey, triggerType, currentLevel, nextLevel, windowHours, prevDueAt, newDueAt, humanIntervention, reason]
  );

  // Never reset created_at_epoch or erase older due_at; start new escalation_due_at timer
  const updTicket = await db.query(
    `UPDATE public.tickets
     SET level = $2,
         escalated = TRUE,
         status = 'Escalated',
         breaches = breaches + 1,
         escalation_due_at = $3,
         human_intervention_required = $4,
         requires_human_review = requires_human_review OR $4,
         timeline = $5::jsonb,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [ticketRow.id, nextLevel, newDueAt, humanIntervention, JSON.stringify(updatedTimeline)]
  );

  return { alreadyProcessed: false, event: insEvt.rows[0], ticket: updTicket.rows[0] };
}

// Helper to read a 4-CSV snapshot directory from disk (never modifies supplied folder)
function readSnapshotFolder(folderPath, versionNameOverride = null) {
  const readReq = (name) => {
    const p = path.join(folderPath, name);
    if (!fs.existsSync(p)) throw new Error(`Missing required policy file: ${name}`);
    return fs.readFileSync(p, 'utf8');
  };
  return {
    versionName: versionNameOverride || path.basename(folderPath),
    departmentsCsv: readReq('department_directory.csv'),
    masterCsv: readReq('grievance_category_master.csv'),
    localRulesCsv: readReq('local_rules.csv'),
    fieldsCsv: readReq('fields.csv')
  };
}


function computeSlaStatus({ status, submittedAt, dueAt, now = new Date() }) {
  const isDone = ['Verified Fixed', 'Resolved'].includes(String(status || ''));
  if (isDone) {
    return { code: 'resolved', label: 'Resolved', progressPct: 100 };
  }
  const nowMs = new Date(now).getTime();
  const dueMs = dueAt ? new Date(dueAt).getTime() : NaN;
  const subMs = submittedAt ? new Date(submittedAt).getTime() : nowMs;
  if (!Number.isFinite(dueMs)) {
    return { code: 'on_track', label: 'On Track', progressPct: 0 };
  }
  if (nowMs > dueMs) {
    return { code: 'overdue', label: 'Overdue', progressPct: 100 };
  }
  const totalMs = Math.max(1, dueMs - subMs);
  const elapsedMs = Math.max(0, nowMs - subMs);
  const remMs = Math.max(0, dueMs - nowMs);
  const progressPct = Math.min(99, Math.max(0, Math.round((elapsedMs / totalMs) * 100)));
  const remHours = remMs / 3600000;
  const isDueSoon = (remMs / totalMs) <= 0.25 || remHours <= 6;
  return {
    code: isDueSoon ? 'due_soon' : 'on_track',
    label: isDueSoon ? 'Due Soon' : 'On Track',
    progressPct
  };
}

module.exports = {
  computeSlaStatus,
  DEFAULT_ESCALATION_HOURS,
  CLOSED_STATUSES,
  stripBom,
  parseCsv,
  parseEscalationHours,
  computeSnapshotHash,
  validatePolicySnapshot,
  validateFieldValue,
  addCalendarDaysIso,
  buildSnapshotIndex,
  evaluateCaseAgainstSnapshot,
  buildReconstructedV1Csvs,
  loadActiveSnapshotFromDb,
  activatePolicySnapshot,
  processEscalationTrigger,
  readSnapshotFolder
};
