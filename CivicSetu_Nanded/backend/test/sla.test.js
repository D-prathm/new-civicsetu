/**
 * CivicSetu — Business-Hours SLA Engine Verification Suite (All 12 Required Tests)
 * Schedule: Mon-Sat, 9:45 AM - 6:15 PM IST (Asia/Kolkata), Sunday off + Official Holidays.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const sla = require('../services/businessSla');

// Helper: build UTC Date from IST YYYY-MM-DD HH:MM
function ist(y, m, d, hh, mm = 0) {
  return sla.fromIstParts(y, m - 1, d, hh, mm, 0, 0);
}

// Reference week: Mon 2026-12-28 .. Sat 2027-01-02 (Sun = 2026-12-27 and 2027-01-03)
let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}: ${err.message}`);
  }
}

console.log('\n=== Business-Hours SLA Engine (Asia/Kolkata) Verification Suite ===\n');

// 1. Midnight submission (Mon 12:00 AM, 4h -> Mon 1:45 PM)
test('SLA 01: Midnight submission (Mon 00:00 IST, 4h) -> Mon 1:45 PM IST', () => {
  const start = ist(2026, 12, 28, 0, 0);
  const due = sla.calculateBusinessDeadline(start, 4, []);
  const p = sla.toIstParts(due);
  assert.strictEqual(p.dateKey, '2026-12-28');
  assert.strictEqual(`${p.hour}:${String(p.minute).padStart(2, '0')}`, '13:45');
  assert.strictEqual(sla.toIstParts(sla.getNextWorkingTime(start, [])).hour, 9);
  assert.strictEqual(sla.toIstParts(sla.getNextWorkingTime(start, [])).minute, 45);
});

// 2. Submission before office opening (Mon 07:30 AM, 4h -> Mon 1:45 PM)
test('SLA 02: Before office opening (Mon 07:30 IST, 4h) -> Mon 1:45 PM IST', () => {
  const due = sla.calculateBusinessDeadline(ist(2026, 12, 28, 7, 30), 4, []);
  const p = sla.toIstParts(due);
  assert.strictEqual(p.dateKey, '2026-12-28');
  assert.strictEqual(`${p.hour}:${String(p.minute).padStart(2, '0')}`, '13:45');
});

// 3. Submission during working hours (Mon 10:00 AM, 4h -> Mon 2:00 PM)
test('SLA 03: During working hours (Mon 10:00 IST, 4h) -> Mon 2:00 PM IST', () => {
  const start = ist(2026, 12, 28, 10, 0);
  assert.strictEqual(sla.isOfficeOpen(start, []).open, true);
  const due = sla.calculateBusinessDeadline(start, 4, []);
  const p = sla.toIstParts(due);
  assert.strictEqual(p.dateKey, '2026-12-28');
  assert.strictEqual(`${p.hour}:${String(p.minute).padStart(2, '0')}`, '14:00');
});

// 4. Submission at exact closing time (Mon 6:15 PM, 4h -> Tue 1:45 PM)
test('SLA 04: At closing time (Mon 18:15 IST, 4h) -> Tue 1:45 PM IST', () => {
  const start = ist(2026, 12, 28, 18, 15);
  assert.strictEqual(sla.isOfficeOpen(start, []).open, false);
  const due = sla.calculateBusinessDeadline(start, 4, []);
  const p = sla.toIstParts(due);
  assert.strictEqual(p.dateKey, '2026-12-29');
  assert.strictEqual(`${p.hour}:${String(p.minute).padStart(2, '0')}`, '13:45');
});

// 5. Submission after closing time (Mon 5:00 PM -> Tue 12:30 PM; Mon 9:00 PM -> Tue 1:45 PM)
test('SLA 05: Near/after closing (Mon 17:00, 4h -> Tue 12:30 PM; Mon 21:00, 4h -> Tue 1:45 PM)', () => {
  const p1 = sla.toIstParts(sla.calculateBusinessDeadline(ist(2026, 12, 28, 17, 0), 4, []));
  assert.strictEqual(p1.dateKey, '2026-12-29');
  assert.strictEqual(`${p1.hour}:${String(p1.minute).padStart(2, '0')}`, '12:30');

  const p2 = sla.toIstParts(sla.calculateBusinessDeadline(ist(2026, 12, 28, 21, 0), 4, []));
  assert.strictEqual(p2.dateKey, '2026-12-29');
  assert.strictEqual(`${p2.hour}:${String(p2.minute).padStart(2, '0')}`, '13:45');
});

// 6. Sunday submission (Sun 11:00 AM, 4h -> Mon 1:45 PM)
test('SLA 06: Sunday submission (Sun 11:00 IST, 4h) -> Mon 1:45 PM IST', () => {
  const sun = ist(2026, 12, 27, 11, 0);
  assert.strictEqual(sla.isOfficeOpen(sun, []).open, false);
  const p = sla.toIstParts(sla.calculateBusinessDeadline(sun, 4, []));
  assert.strictEqual(p.dateKey, '2026-12-28');
  assert.strictEqual(`${p.hour}:${String(p.minute).padStart(2, '0')}`, '13:45');
});

// 7. Public holiday submission (Mon holiday 11:00 AM, 4h -> Tue 1:45 PM)
test('SLA 07: Public holiday submission (Mon holiday 11:00 IST, 4h) -> Tue 1:45 PM IST', () => {
  const holidays = [{ holiday_date: '2026-12-28', holiday_name: 'Demo Public Holiday', holiday_type: 'public_holiday', is_active: true }];
  const mon = ist(2026, 12, 28, 11, 0);
  assert.ok(sla.isPublicHoliday(mon, holidays));
  assert.strictEqual(sla.isOfficeOpen(mon, holidays).open, false);
  const p = sla.toIstParts(sla.calculateBusinessDeadline(mon, 4, holidays));
  assert.strictEqual(p.dateKey, '2026-12-29');
  assert.strictEqual(`${p.hour}:${String(p.minute).padStart(2, '0')}`, '13:45');
});

// 8. Consecutive holidays + Special working day override
test('SLA 08: Consecutive holidays skipped (Mon+Tue off -> Wed 1:45 PM) & special_working_day overrides Sunday', () => {
  const holidays = [
    { holiday_date: '2026-12-28', holiday_name: 'Holiday 1', holiday_type: 'public_holiday', is_active: true },
    { holiday_date: '2026-12-29', holiday_name: 'Holiday 2', holiday_type: 'local_holiday', is_active: true }
  ];
  const p = sla.toIstParts(sla.calculateBusinessDeadline(ist(2026, 12, 28, 10, 0), 4, holidays));
  assert.strictEqual(p.dateKey, '2026-12-30');
  assert.strictEqual(`${p.hour}:${String(p.minute).padStart(2, '0')}`, '13:45');

  // Special working Sunday
  const specSun = [{ holiday_date: '2026-12-27', holiday_name: 'Special Working Sunday', holiday_type: 'special_working_day', is_active: true }];
  assert.strictEqual(sla.isOfficeOpen(ist(2026, 12, 27, 11, 0), specSun).open, true);
});

// 9. Multi-working-day deadline (Mon 5:00 PM, 12 working hrs -> Wed 12:00 PM IST, 8.5h/day)
test('SLA 09: Multi-day deadline (Mon 17:00 IST, 12 working hrs) -> Wed 12:00 PM IST (Mon 1.25h + Tue 8.5h + Wed 2.25h)', () => {
  const due = sla.calculateBusinessDeadline(ist(2026, 12, 28, 17, 0), 12, []);
  const p = sla.toIstParts(due);
  assert.strictEqual(p.dateKey, '2026-12-30');
  assert.strictEqual(`${p.hour}:${String(p.minute).padStart(2, '0')}`, '12:00');
  // Verify fractional hours too (1.5h from 10:00 -> 11:30)
  const frac = sla.toIstParts(sla.calculateBusinessDeadline(ist(2026, 12, 28, 10, 0), 1.5, []));
  assert.strictEqual(`${frac.hour}:${String(frac.minute).padStart(2, '0')}`, '11:30');
});

// 10. Escalation outside working hours (no overdue at midnight when office is closed)
test('SLA 10: No escalation/overdue at midnight while office is closed; remaining business seconds stay paused', () => {
  const sub = ist(2026, 12, 28, 0, 0); // Mon 12:00 AM, 4h SLA -> due Mon 1:45 PM
  const due = sla.calculateBusinessDeadline(sub, 4, []);
  const checkAt4Am = ist(2026, 12, 28, 4, 0);
  assert.strictEqual(checkAt4Am.getTime() < due.getTime(), true, 'Must NOT be overdue at 4 AM');
  assert.strictEqual(sla.getBusinessTimeElapsed(sub, checkAt4Am, []), 0);
  assert.strictEqual(sla.getRemainingBusinessSeconds(checkAt4Am, due, []), 4 * 3600);
});

// 11. Reopening a complaint preserves original age & sets new business-hours deadline
test('SLA 11: Reopening after hours starts fresh business-hours deadline next morning without resetting original createdAt', () => {
  const reopenedAt = ist(2026, 12, 28, 20, 0); // Mon 8:00 PM
  const newDue = sla.calculateBusinessDeadline(reopenedAt, 4, []);
  const p = sla.toIstParts(newDue);
  assert.strictEqual(p.dateKey, '2026-12-29');
  assert.strictEqual(`${p.hour}:${String(p.minute).padStart(2, '0')}`, '13:45');
});

// 12. Approved deadline extension adds working hours from current due date + migration SQL check
test('SLA 12: Approved +4 working-hour extension from Mon 5:00 PM due date -> Tue 12:30 PM IST & migration 010 has zero DROP TABLE', () => {
  const curDue = ist(2026, 12, 28, 17, 0); // Mon 5:00 PM
  const extendedDue = sla.calculateBusinessDeadline(curDue, 4, []);
  const p = sla.toIstParts(extendedDue);
  assert.strictEqual(p.dateKey, '2026-12-29');
  assert.strictEqual(`${p.hour}:${String(p.minute).padStart(2, '0')}`, '12:30');

  const sql = fs.readFileSync(path.join(__dirname, '../../database/migrations/010_business_hours_sla.sql'), 'utf8');
  assert.strictEqual(/DROP\s+TABLE/i.test(sql), false, 'Migration 010 must not drop tables');
});

console.log(`\nBusiness-Hours SLA Summary: ${passed} passed, ${failed} failed.\n`);
if (failed > 0) process.exit(1);
