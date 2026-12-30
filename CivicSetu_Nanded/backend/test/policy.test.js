/**
 * CivicSetu Extension 01 — Comprehensive Verification Suite
 * Covers:
 *  1. Normal V1 -> V2 -> V3 -> V4 progression on C001 Nanded
 *  2. All 4 invalid_V3 files in isolated temp copies (exact row & cause) + valid V3 activation
 *  3. Edge cases: local_rules override, master safeguard non-downgrade, V3/V4 field schema changes
 *  4. Transactional activation, rollback on error, repeat-import idempotency, open-case re-evaluation,
 *     completed-history preservation, and V4 single-trigger escalation progression
 *  5. Security & privacy: RBAC enforcement + identity masking + non-destructive SQL migration check
 *  6. Sample batch check against V2, V3, V4 policy_cases.csv (demo date 2026-12-29)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const policyEngine = require('../services/policyEngine');
const { loadPresetCsvs, loadInvalidV3TempCopy } = require('../routes/policy');

const SNAPSHOTS_DIR = path.join(__dirname, '../../data/policy_snapshots');
const DEMO_DATE = '2026-12-29';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}: ${err.message}`);
  }
}

// Lightweight transactional in-memory PostgreSQL pool stub for deterministic DB logic verification
function createMockPool() {
  const state = {
    versionSeq: 0,
    policy_versions: [],
    policy_departments: [],
    policy_categories: [],
    policy_local_rules: [],
    policy_fields: [],
    policy_validation_logs: [],
    ticket_policy_history: [],
    ticket_escalation_events: [],
    tickets: [
      {
        id: 'CIV-2026-000001',
        complaint_id: 'CIV-2026-000001',
        hash: '0xabc123',
        summary: 'Deep pothole near Vazirabad Chowk',
        department: 'Public Works Department',
        officer: 'Public Works Department - Duty Officer (Demo)',
        status: 'Assigned',
        category_id: 'C001',
        taluka: 'Nanded',
        policy_version: 'V1 (Reconstructed Baseline)',
        created_at: new Date('2026-12-29T09:00:00Z'),
        created_at_epoch: Math.floor(new Date('2026-12-29T09:00:00Z').getTime() / 1000),
        sla_total_sec: 5 * 86400,
        due_at: new Date('2027-01-03T00:00:00Z'),
        answers_json: {},
        missing_fields: [],
        invalid_fields: [],
        requires_human_review: false,
        identity_protected: false,
        evidence_mode: 'original',
        escalation_hours: '24|12',
        level: 0,
        breaches: 0,
        escalated: false,
        human_intervention_required: false,
        archived_at: null,
        timeline: [['Just now', 'Submitted under V1']]
      },
      {
        id: 'CIV-2026-000002',
        complaint_id: 'CIV-2026-000002',
        hash: '0xdef456',
        summary: 'Old resolved pothole (must remain untouched)',
        department: 'Public Works Department',
        officer: 'Public Works Department - Duty Officer (Demo)',
        status: 'Verified Fixed',
        category_id: 'C001',
        taluka: 'Nanded',
        policy_version: 'V1 (Reconstructed Baseline)',
        created_at: new Date('2026-12-10T09:00:00Z'),
        created_at_epoch: Math.floor(new Date('2026-12-10T09:00:00Z').getTime() / 1000),
        sla_total_sec: 5 * 86400,
        due_at: new Date('2026-12-15T00:00:00Z'),
        answers_json: {},
        archived_at: null,
        timeline: [['Earlier', 'Verified Fixed']]
      }
    ]
  };

  let snapshotBeforeTx = null;

  async function runQuery(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (q === 'BEGIN') {
      snapshotBeforeTx = JSON.parse(JSON.stringify(state));
      return { rows: [] };
    }
    if (q === 'COMMIT') {
      snapshotBeforeTx = null;
      return { rows: [] };
    }
    if (q === 'ROLLBACK') {
      if (snapshotBeforeTx) Object.assign(state, snapshotBeforeTx);
      snapshotBeforeTx = null;
      return { rows: [] };
    }
    if (q.startsWith('SELECT pg_advisory_xact_lock')) return { rows: [] };

    if (q.startsWith('SELECT * FROM public.policy_versions WHERE is_active = TRUE')) {
      return { rows: state.policy_versions.filter((v) => v.is_active).slice(-1) };
    }
    if (q.startsWith('UPDATE public.policy_versions SET is_active = FALSE')) {
      state.policy_versions.forEach((v) => { v.is_active = false; });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO public.policy_versions')) {
      const row = {
        id: ++state.versionSeq,
        version_name: params[0],
        snapshot_hash: params[1],
        is_active: true,
        is_reconstructed: params[2],
        source_label: params[3],
        activated_by: params[4],
        activated_at: new Date().toISOString(),
        counts_json: JSON.parse(params[5])
      };
      state.policy_versions.push(row);
      return { rows: [row] };
    }
    if (q.startsWith('INSERT INTO public.policy_departments')) {
      state.policy_departments.push({ version_id: params[0], department_id: params[1], department_name: params[2] });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO public.policy_categories')) {
      state.policy_categories.push({ version_id: params[0], category_id: params[1] });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO public.policy_local_rules')) {
      state.policy_local_rules.push({ version_id: params[0], category_id: params[1], taluka: params[2] });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO public.policy_fields')) {
      state.policy_fields.push({ version_id: params[0], field_id: params[1] });
      return { rows: [] };
    }
    if (q.startsWith('INSERT INTO public.policy_validation_logs')) {
      state.policy_validation_logs.push({
        version_name: params[0], file_name: params[1], row_number: params[2], error_code: params[3], error_cause: params[4], actor: params[5]
      });
      return { rows: [] };
    }
    if (q.startsWith('SELECT * FROM public.tickets WHERE archived_at IS NULL')) {
      return {
        rows: state.tickets.filter((t) => !t.archived_at && !['Verified Fixed', 'Resolved'].includes(t.status) && t.category_id)
      };
    }
    if (q.startsWith('UPDATE public.tickets SET policy_version = $2')) {
      const t = state.tickets.find((x) => x.id === params[0]);
      t.policy_version = params[1];
      t.department_id = params[2];
      t.department = params[3];
      t.officer = params[4];
      t.sla_total_sec = params[5];
      t.due_at = params[6];
      t.requires_human_review = params[7];
      t.identity_protected = params[8];
      t.evidence_mode = params[9];
      t.escalation_hours = params[10];
      t.missing_fields = JSON.parse(params[11]);
      t.invalid_fields = JSON.parse(params[12]);
      t.timeline = JSON.parse(params[13]);
      return { rows: [t] };
    }
    if (q.startsWith('INSERT INTO public.ticket_policy_history')) {
      state.ticket_policy_history.push({ ticket_id: params[0], policy_version: params[1], department_name: params[4], due_at: params[7] });
      return { rows: [] };
    }
    if (q.startsWith('SELECT * FROM public.ticket_escalation_events WHERE ticket_id = $1 AND trigger_key = $2')) {
      return { rows: state.ticket_escalation_events.filter((e) => e.ticket_id === params[0] && e.trigger_key === params[1]) };
    }
    if (q.startsWith('INSERT INTO public.ticket_escalation_events')) {
      const evt = {
        ticket_id: params[0], trigger_key: params[1], trigger_type: params[2],
        from_level: params[3], to_level: params[4], window_hours: params[5],
        previous_due_at: params[6], new_due_at: params[7], human_intervention_flagged: params[8], reason: params[9]
      };
      state.ticket_escalation_events.push(evt);
      return { rows: [evt] };
    }
    if (q.startsWith('UPDATE public.tickets SET level = $2')) {
      const t = state.tickets.find((x) => x.id === params[0]);
      t.level = params[1];
      t.escalated = true;
      t.status = 'Escalated';
      t.breaches = (t.breaches || 0) + 1;
      t.escalation_due_at = params[2];
      t.human_intervention_required = params[3];
      t.requires_human_review = t.requires_human_review || params[3];
      t.timeline = JSON.parse(params[4]);
      return { rows: [t] };
    }
    throw new Error(`Unhandled mock query: ${q}`);
  }

  return {
    state,
    query: runQuery,
    connect: async () => ({ query: runQuery, release: () => {} })
  };
}

async function run() {
  console.log('\n=== Extension 01: Live Policy & Schema Changes Verification Suite ===\n');

  // 1. Validate V1 (Reconstructed), V2, V3, V4 snapshots
  const v1 = loadPresetCsvs('V1_RECONSTRUCTED');
  const v2 = loadPresetCsvs('V2');
  const v3 = loadPresetCsvs('V3');
  const v4 = loadPresetCsvs('V4');

  await test('TEST 1: V1 (Reconstructed), V2, V3, V4 all pass strict 4-CSV validation', () => {
    for (const snap of [v1, v2, v3, v4]) {
      const res = policyEngine.validatePolicySnapshot(snap);
      assert.strictEqual(res.valid, true, `${snap.versionName} failed: ${JSON.stringify(res.errors)}`);
    }
    assert.strictEqual(policyEngine.validatePolicySnapshot(v2).parsed.categories.length, 40);
    assert.strictEqual(policyEngine.validatePolicySnapshot(v3).parsed.categories.length, 50);
    assert.strictEqual(policyEngine.validatePolicySnapshot(v4).parsed.categories.length, 60);
  });

  // 2. Same query (C001 Nanded) progression V1 -> V2 -> V3 -> V4
  await test('TEST 2: Same C001 Nanded query updates dept, deadline, fields, evidence & escalation across V1->V2->V3->V4', () => {
    const evalFor = (snap) => {
      const idx = policyEngine.buildSnapshotIndex(policyEngine.validatePolicySnapshot(snap).parsed);
      return policyEngine.evaluateCaseAgainstSnapshot(idx, {
        category_id: 'C001',
        taluka: 'Nanded',
        submitted_on: DEMO_DATE,
        reference_date: DEMO_DATE,
        answers_json: {}
      });
    };
    const r1 = evalFor(v1);
    const r2 = evalFor(v2);
    const r3 = evalFor(v3);
    const r4 = evalFor(v4);

    assert.strictEqual(r1.department_id, 'D001');
    assert.strictEqual(r1.due_date, '2027-01-03'); // 5 days
    assert.deepStrictEqual(r1.missing_fields, []);

    assert.strictEqual(r2.department_id, 'D021');
    assert.strictEqual(r2.due_date, '2027-01-02'); // 4 days
    assert.deepStrictEqual(r2.missing_fields, ['landmark']);
    assert.strictEqual(r2.evidence_mode, 'original');
    assert.strictEqual(r2.escalation_hours, '24|12');

    assert.strictEqual(r3.department_id, 'D021');
    assert.strictEqual(r3.due_date, '2026-12-31'); // 2 days
    assert.deepStrictEqual(r3.missing_fields, ['landmark', 'access_blocked']);
    assert.strictEqual(r3.evidence_mode, 'before_after');

    assert.strictEqual(r4.department_id, 'D021');
    assert.strictEqual(r4.due_date, '2027-01-01'); // 3 days
    assert.deepStrictEqual(r4.missing_fields, ['landmark', 'access_blocked', 'days_seen']);
    assert.strictEqual(r4.escalation_hours, '12|6');
  });

  // 3. All 4 invalid_V3 files tested independently in isolated temp copies
  await test('TEST 3A: invalid_V3/duplicate_id.csv rejected at Row 52 (DUPLICATE_KEY C001)', () => {
    const bad = loadInvalidV3TempCopy('duplicate_id.csv');
    const res = policyEngine.validatePolicySnapshot(bad);
    assert.strictEqual(res.valid, false);
    assert.ok(res.errors.some((e) => e.row === 52 && e.code === 'DUPLICATE_KEY' && e.cause.includes('C001')));
  });

  await test('TEST 3B: invalid_V3/unknown_department.csv rejected at Row 9 (UNKNOWN_DEPARTMENT D999)', () => {
    const bad = loadInvalidV3TempCopy('unknown_department.csv');
    const res = policyEngine.validatePolicySnapshot(bad);
    assert.strictEqual(res.valid, false);
    assert.ok(res.errors.some((e) => e.row === 9 && e.code === 'UNKNOWN_DEPARTMENT' && e.cause.includes('D999')));
  });

  await test('TEST 3C: invalid_V3/unknown_field.csv rejected at Row 8 (UNKNOWN_FIELD floor_number)', () => {
    const bad = loadInvalidV3TempCopy('unknown_field.csv');
    const res = policyEngine.validatePolicySnapshot(bad);
    assert.strictEqual(res.valid, false);
    assert.ok(res.errors.some((e) => e.row === 8 && e.code === 'UNKNOWN_FIELD' && e.cause.includes('floor_number')));
  });

  await test('TEST 3D: invalid_V3/unsafe_closure.csv rejected at Row 18 (UNSAFE_CLOSURE C017)', () => {
    const bad = loadInvalidV3TempCopy('unsafe_closure.csv');
    const res = policyEngine.validatePolicySnapshot(bad);
    assert.strictEqual(res.valid, false);
    assert.ok(res.errors.some((e) => e.row === 18 && e.code === 'UNSAFE_CLOSURE' && e.cause.includes('C017')));
  });

  // 4. Local rules override & master safeguard non-downgrade
  await test('TEST 4: local_rules overrides dept/SLA/review; require_review=False never removes master protections', () => {
    const idx2 = policyEngine.buildSnapshotIndex(policyEngine.validatePolicySnapshot(v2).parsed);
    // C001 + Hadgaon has local_rule: D001, 3 days, require_review=True
    const hadgaon = policyEngine.evaluateCaseAgainstSnapshot(idx2, {
      category_id: 'C001', taluka: 'Hadgaon', submitted_on: DEMO_DATE, answers_json: { landmark: 'Bus Stand' }
    });
    assert.strictEqual(hadgaon.matched_local_rule, true);
    assert.strictEqual(hadgaon.department_id, 'D001');
    assert.strictEqual(hadgaon.sla_days, 3);
    assert.strictEqual(hadgaon.requires_human_review, true);

    // Protected category must remain human-reviewed & identity-protected even if local_rules has require_review=False
    const protCat = policyEngine.validatePolicySnapshot(v2).parsed.categories.find((c) => c.sensitive || c.identity_hiding);
    assert.ok(protCat, 'Expected at least one protected category in V2');
    const protEval = policyEngine.evaluateCaseAgainstSnapshot(idx2, {
      category_id: protCat.category_id, taluka: 'Nanded', submitted_on: DEMO_DATE, answers_json: {}
    });
    assert.strictEqual(protEval.requires_human_review, true);
    assert.strictEqual(protEval.identity_protected, true);
    assert.strictEqual(protEval.auto_resolution_allowed, false);
  });

  // 5. Dynamic schema validation (V3 expands impact; V4 narrows affected_sites 1..500 -> 1..100)
  await test('TEST 5: Dynamic fields.csv validation enforces V3 impact enum and V4 affected_sites 1..100 range', () => {
    const f3 = new Map(policyEngine.validatePolicySnapshot(v3).parsed.fields.map((f) => [f.field_id, f]));
    const f4 = new Map(policyEngine.validatePolicySnapshot(v4).parsed.fields.map((f) => [f.field_id, f]));

    assert.strictEqual(policyEngine.validateFieldValue(f3.get('impact'), 'district').ok, true);
    assert.strictEqual(policyEngine.validateFieldValue(f3.get('affected_sites'), 250).ok, true);
    assert.strictEqual(policyEngine.validateFieldValue(f4.get('affected_sites'), 250).ok, false); // narrowed to 1..100 in V4!
    assert.strictEqual(policyEngine.validateFieldValue(f4.get('affected_sites'), 100).ok, true);
    assert.strictEqual(policyEngine.validateFieldValue(f4.get('affected_sites'), 12.5).ok, false); // whole number only
    assert.strictEqual(policyEngine.validateFieldValue(f4.get('landmark'), '   ').ok, false); // nonempty after trim
  });

  // 6. Full live activation lifecycle: V1 -> V2 -> invalid_V3 (stays V2) -> repeat V2 (idempotent) -> valid V3 -> V4
  await test('TEST 6: Live transactional activation preserves V2 on invalid_V3, blocks duplicate imports, re-evaluates open cases & leaves completed history untouched', async () => {
    const mockPool = createMockPool();

    const actV1 = await policyEngine.activatePolicySnapshot(mockPool, v1, 'senior:test');
    assert.strictEqual(actV1.ok, true);

    const actV2 = await policyEngine.activatePolicySnapshot(mockPool, v2, 'senior:test');
    assert.strictEqual(actV2.ok, true);
    assert.strictEqual(actV2.reevaluatedCount, 1); // ONLY open CIV-2026-000001, NOT Verified Fixed CIV-2026-000002

    const openT = mockPool.state.tickets[0];
    const closedT = mockPool.state.tickets[1];
    assert.strictEqual(openT.department, 'Road Inspection Cell');
    assert.strictEqual(new Date(openT.due_at).toISOString().slice(0, 10), '2027-01-02');
    assert.strictEqual(closedT.department, 'Public Works Department'); // completed history untouched!
    assert.strictEqual(closedT.policy_version, 'V1 (Reconstructed Baseline)');

    // Repeat V2 import must be idempotent (zero duplicate re-evaluations)
    const repeatV2 = await policyEngine.activatePolicySnapshot(mockPool, v2, 'senior:test');
    assert.strictEqual(repeatV2.ok, true);
    assert.strictEqual(repeatV2.alreadyActive, true);
    assert.strictEqual(repeatV2.reevaluatedCount, 0);

    // Try all 4 invalid_V3 files -> all rejected, V2 stays active!
    for (const badFile of ['duplicate_id.csv', 'unknown_department.csv', 'unknown_field.csv', 'unsafe_closure.csv']) {
      const badRes = await policyEngine.activatePolicySnapshot(mockPool, loadInvalidV3TempCopy(badFile), 'senior:test');
      assert.strictEqual(badRes.ok, false);
      const activeNow = mockPool.state.policy_versions.find((v) => v.is_active);
      assert.strictEqual(activeNow.version_name, 'V2', `Active version must stay V2 after ${badFile}`);
    }
    assert.strictEqual(mockPool.state.policy_validation_logs.length, 4);

    // Now valid V3 and V4 activate cleanly
    const actV3 = await policyEngine.activatePolicySnapshot(mockPool, v3, 'senior:test');
    assert.strictEqual(actV3.ok, true);
    assert.strictEqual(openT.evidence_mode, 'before_after');
    assert.strictEqual(new Date(openT.due_at).toISOString().slice(0, 10), '2026-12-31');

    const actV4 = await policyEngine.activatePolicySnapshot(mockPool, v4, 'senior:test');
    assert.strictEqual(actV4.ok, true);
    assert.strictEqual(openT.escalation_hours, '12|6');
    assert.strictEqual(new Date(openT.due_at).toISOString().slice(0, 10), '2027-01-01');
    assert.ok(mockPool.state.ticket_policy_history.length >= 4); // Full history preserved
  });

  // 7. V4 Escalation progression & single-trigger idempotency
  await test('TEST 7: V4 escalation advances L0->L1(12h)->L2(6h)->Human Intervention, counting each trigger once', async () => {
    const mockPool = createMockPool();
    await policyEngine.activatePolicySnapshot(mockPool, v4, 'senior:test');
    const t = mockPool.state.tickets[0];
    const origCreatedEpoch = t.created_at_epoch;

    const e1 = await policyEngine.processEscalationTrigger(mockPool, t, {
      triggerKey: 'miss_L0', triggerType: 'SLA_MISSED', reason: 'Missed initial SLA', nowDate: new Date('2027-01-01T10:00:00Z')
    });
    assert.strictEqual(e1.alreadyProcessed, false);
    assert.strictEqual(e1.event.to_level, 1);
    assert.strictEqual(e1.event.window_hours, 12);

    // Re-running exact same trigger must NOT double-escalate
    const e1Dup = await policyEngine.processEscalationTrigger(mockPool, t, {
      triggerKey: 'miss_L0', triggerType: 'SLA_MISSED', reason: 'Duplicate check'
    });
    assert.strictEqual(e1Dup.alreadyProcessed, true);
    assert.strictEqual(t.level, 1);

    // Level 1 -> Level 2 (senior officer 6h)
    const e2 = await policyEngine.processEscalationTrigger(mockPool, t, {
      triggerKey: 'miss_L1', triggerType: 'SLA_MISSED', reason: 'Supervisor missed 12h window', nowDate: new Date('2027-01-01T22:00:00Z')
    });
    assert.strictEqual(e2.event.to_level, 2);
    assert.strictEqual(e2.event.window_hours, 6);

    // Level 2 (top level) -> Human Intervention flag
    const e3 = await policyEngine.processEscalationTrigger(mockPool, t, {
      triggerKey: 'miss_L2', triggerType: 'SLA_MISSED', reason: 'Senior officer missed 6h window', nowDate: new Date('2027-01-02T04:00:00Z')
    });
    assert.strictEqual(e3.event.human_intervention_flagged, true);
    assert.strictEqual(t.human_intervention_required, true);
    assert.strictEqual(t.created_at_epoch, origCreatedEpoch); // Overall age NEVER reset
  });

  // 8. Migration SQL safety & RBAC checks
  await test('TEST 8: Migration 009 is strictly additive (zero DROP TABLE) and policy activation enforces senior RBAC', () => {
    const sql = fs.readFileSync(path.join(__dirname, '../../database/migrations/009_live_policy_engine.sql'), 'utf8');
    assert.strictEqual(/DROP\s+TABLE/i.test(sql), false, 'Migration must not contain DROP TABLE');
    const routeSrc = fs.readFileSync(path.join(__dirname, '../routes/policy.js'), 'utf8');
    assert.ok(routeSrc.includes("app.post('/api/policy/activate', auth('senior')"), 'Activation must enforce senior auth');
    assert.ok(routeSrc.includes("app.use('/api/policy/activate', gateway)"), 'Activation must pass through adminGateway');
  });

  // 9. Sample batch verification against V2, V3, V4 policy_cases.csv (2026-12-29)
  await test('TEST 9: Batch sample check (100 rows each) on V2, V3, V4 policy_cases.csv succeeds with zero errors', () => {
    for (const [name, snap] of [['V2', v2], ['V3', v3], ['V4', v4]]) {
      const idx = policyEngine.buildSnapshotIndex(policyEngine.validatePolicySnapshot(snap).parsed);
      const casesCsv = fs.readFileSync(path.join(SNAPSHOTS_DIR, name, 'policy_cases.csv'), 'utf8');
      const parsed = policyEngine.parseCsv(casesCsv);
      assert.strictEqual(parsed.rows.length, 8000, `${name}/policy_cases.csv should have 8000 rows`);
      const sample = parsed.rows.slice(0, 100);
      for (const { data: row } of sample) {
        const ev = policyEngine.evaluateCaseAgainstSnapshot(idx, {
          category_id: row.category_id,
          taluka: row.taluka,
          submitted_on: row.submitted_on,
          reference_date: DEMO_DATE,
          answers_json: row.answers_json
        });
        assert.strictEqual(ev.ok, true, `${name} case ${row.test_id} failed: ${ev.error}`);
        assert.ok(ev.department_id && ev.due_date, `${name} case ${row.test_id} missing dept/due_date`);
      }
    }
  });

  console.log(`\nExtension 01 Summary: ${passed} passed, ${failed} failed.\n`);
  if (failed > 0) process.exit(1);
}

run();
