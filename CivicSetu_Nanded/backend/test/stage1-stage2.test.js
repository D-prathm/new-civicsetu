const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { execSync } = require('child_process');
const policyEngine = require('../services/policyEngine');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.message}`);
    failed++;
  }
}

console.log('\n=== Stage 1 (Dynamic SLA) & Stage 2 (Automatic Dept Assignment) Verification Suite ===\n');

const v4Dir = path.join(__dirname, '../../data/policy_snapshots/V4');
const v4Snap = policyEngine.readSnapshotFolder(v4Dir, 'V4');
const v4Validation = policyEngine.validatePolicySnapshot(v4Snap);
assert.strictEqual(v4Validation.valid, true, `V4 policy snapshot must validate: ${JSON.stringify(v4Validation.errors)}`);
const idx = policyEngine.buildSnapshotIndex(v4Validation.parsed);

const ALL_16_TALUKAS = [
  'Nanded', 'Ardhapur', 'Mudkhed', 'Bhokar', 'Umri', 'Loha', 'Kandhar',
  'Kinwat', 'Himayatnagar', 'Hadgaon', 'Mahur', 'Degloor', 'Mukhed',
  'Dharmabad', 'Biloli', 'Naigaon'
];

test('STAGE 1/2-01: All 16 Nanded talukas evaluate cleanly with local-rule precedence & category fallback', () => {
  let localCount = 0;
  let fallbackCount = 0;
  for (const taluka of ALL_16_TALUKAS) {
    for (const cat of v4Validation.parsed.categories.slice(0, 10)) {
      const ev = policyEngine.evaluateCaseAgainstSnapshot(idx, {
        category_id: cat.category_id,
        taluka,
        submitted_on: '2026-12-29',
        answers_json: {}
      });
      assert.strictEqual(ev.ok, true, `Failed for ${cat.category_id} / ${taluka}: ${ev.error}`);
      assert(idx.deptMap.has(ev.department_id), `Department ID ${ev.department_id} must exist in department_directory`);
      if (ev.matched_local_rule) {
        assert.strictEqual(ev.sla_policy_source, 'local_rule');
        assert.strictEqual(ev.assignment_policy_source, 'local_rule');
        localCount++;
      } else {
        assert.strictEqual(ev.sla_policy_source, 'category_default');
        assert.strictEqual(ev.assignment_policy_source, 'category_default');
        fallbackCount++;
      }
    }
  }
  assert(localCount > 0 && fallbackCount > 0, `Expected both local overrides (${localCount}) and fallbacks (${fallbackCount})`);
});

test('STAGE 1/2-02: Local rule overrides both SLA days and Department over category default', () => {
  const sampleRule = v4Validation.parsed.localRules[0];
  assert(sampleRule, 'V4 must contain local rules');
  const ev = policyEngine.evaluateCaseAgainstSnapshot(idx, {
    category_id: sampleRule.category_id,
    taluka: sampleRule.taluka,
    submitted_on: '2026-12-29',
    answers_json: {}
  });
  assert.strictEqual(ev.ok, true);
  assert.strictEqual(ev.matched_local_rule, true);
  assert.strictEqual(ev.sla_policy_source, 'local_rule');
  assert.strictEqual(ev.department_id, sampleRule.department_id);
  assert.strictEqual(ev.sla_days, Number(sampleRule.sla_days));
});

test('STAGE 1/2-03: Rejects unknown department_id not present in department_directory.csv', () => {
  const badIdx = {
    ...idx,
    deptMap: new Map() // empty directory
  };
  const ev = policyEngine.evaluateCaseAgainstSnapshot(badIdx, {
    category_id: v4Validation.parsed.categories[0].category_id,
    taluka: 'Nanded',
    submitted_on: '2026-12-29',
    answers_json: {}
  });
  assert.strictEqual(ev.ok, false);
  assert(ev.error.includes('Invalid department_id'));
});

test('STAGE 1/2-04: computeSlaStatus accurately computes On Track, Due Soon, Overdue, and Resolved', () => {
  const now = new Date('2026-12-30T10:00:00Z');
  const onTrack = policyEngine.computeSlaStatus({
    status: 'In Progress',
    submittedAt: new Date('2026-12-30T06:00:00Z'),
    dueAt: new Date('2027-01-02T06:00:00Z'),
    now
  });
  assert.strictEqual(onTrack.code, 'on_track');
  assert.strictEqual(onTrack.label, 'On Track');

  const dueSoon = policyEngine.computeSlaStatus({
    status: 'Assigned',
    submittedAt: new Date('2026-12-29T10:00:00Z'),
    dueAt: new Date('2026-12-30T13:00:00Z'), // 3h left
    now
  });
  assert.strictEqual(dueSoon.code, 'due_soon');
  assert.strictEqual(dueSoon.label, 'Due Soon');

  const overdue = policyEngine.computeSlaStatus({
    status: 'Escalated',
    submittedAt: new Date('2026-12-28T10:00:00Z'),
    dueAt: new Date('2026-12-29T10:00:00Z'),
    now
  });
  assert.strictEqual(overdue.code, 'overdue');
  assert.strictEqual(overdue.label, 'Overdue');
  assert.strictEqual(overdue.progressPct, 100);

  const resolved = policyEngine.computeSlaStatus({
    status: 'Verified Fixed',
    submittedAt: new Date('2026-12-28T10:00:00Z'),
    dueAt: new Date('2026-12-29T10:00:00Z'),
    now
  });
  assert.strictEqual(resolved.code, 'resolved');
  assert.strictEqual(resolved.label, 'Resolved');
});

test('STAGE 1/2-05: Read-only verification across V4 policy_cases.csv (8,000 rows, zero DB inserts)', () => {
  const casesCsv = fs.readFileSync(path.join(v4Dir, 'policy_cases.csv'), 'utf8');
  const rows = policyEngine.parseCsv(casesCsv).rows.map((r) => r.data);
  assert(rows.length >= 8000, 'Expected 8,000 V4 policy_cases rows');
  const seenTalukas = new Set();
  for (const row of rows) {
    seenTalukas.add(row.taluka);
    const ev = policyEngine.evaluateCaseAgainstSnapshot(idx, {
      category_id: row.category_id,
      taluka: row.taluka,
      submitted_on: row.submitted_on || '2026-12-29',
      answers_json: row.answers_json || '{}'
    });
    assert.strictEqual(ev.ok, true, `V4 case ${row.case_id} failed: ${ev.error}`);
  }
  assert(seenTalukas.size >= 16, `Expected all 16 talukas in V4 policy_cases.csv, found ${seenTalukas.size}`);
});

test('STAGE 1/2-06: Migration 013 is strictly additive (zero DROP TABLE) & server preserves SLA clock on reassignment', () => {
  const mig013 = fs.readFileSync(path.join(__dirname, '../../database/migrations/013_dynamic_sla_and_assignment_history.sql'), 'utf8');
  const migSqlOnly = mig013.replace(/--.*$/gm, ''); assert(!/DROP\s+TABLE/i.test(migSqlOnly), 'Migration 013 must have zero DROP TABLE statements');
  assert(mig013.includes('department_assignment_history'));
  const srv = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  assert(srv.includes('/api/complaints/:id/assignment-history'));
  assert(srv.includes('/api/analytics/sla-summary'));
  assert(srv.includes('original SLA deadline preserved'));
});

test('STAGE 1/2-07: Frontend Stage 1 & 2 UI files parse cleanly and include required dashboard components', () => {
  execSync('node --check ' + path.join(__dirname, '../../frontend/js/sla-assignment-ui.js'));
  const idxHtml = fs.readFileSync(path.join(__dirname, '../../frontend/index.html'), 'utf8');
  const offHtml = fs.readFileSync(path.join(__dirname, '../../frontend/officer-dashboard.html'), 'utf8');
  const commHtml = fs.readFileSync(path.join(__dirname, '../../frontend/commissioner-dashboard.html'), 'utf8');
  assert(idxHtml.includes('sla-assignment-ui.js') && idxHtml.includes('renderCitizenSlaCard'));
  assert(offHtml.includes('sla-assignment-ui.js') && offHtml.includes('taluka-filter') && offHtml.includes('sla-filter') && offHtml.includes('cat-filter'));
  assert(commHtml.includes('sla-assignment-ui.js') && commHtml.includes('taluka-grid') && commHtml.includes('/api/analytics/sla-summary') && commHtml.includes('History / Reassign'));
});

console.log(`\nStage 1 & Stage 2 Summary: ${passed} passed, ${failed} failed.\n`);
process.exit(failed ? 1 : 0);
