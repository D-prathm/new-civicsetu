/**
 * CivicSetu — Business-Hours SLA Engine (Asia/Kolkata, UTC+05:30)
 *
 * Official Nanded Office Schedule:
 *   - Working days: Monday to Saturday (Sunday off unless declared special_working_day)
 *   - Working hours: 09:45 AM to 06:15 PM IST (8.5 working hours = 510 minutes = 30,600 seconds/day)
 *   - Public/Local holidays: Skipped completely (stored in PostgreSQL public.office_holidays)
 *   - Storage: All Date outputs are standard UTC Date objects; display helpers format in IST.
 *
 * Exported Core Functions:
 *   1. calculateBusinessDeadline(startDate, slaHours, holidays)
 *   2. getNextWorkingTime(date, holidays)
 *   3. getRemainingBusinessSeconds(nowDate, dueDate, holidays)
 *   4. isOfficeOpen(date, holidays)
 *   5. isPublicHoliday(date, holidays)
 *   6. getBusinessTimeElapsed(startDate, nowDate, holidays)
 */

const IST_OFFSET_MIN = 330; // Asia/Kolkata is fixed UTC+05:30 (no DST)
const IST_OFFSET_MS = IST_OFFSET_MIN * 60 * 1000;

const OPEN_HOUR = 9;
const OPEN_MIN = 45;
const CLOSE_HOUR = 18;
const CLOSE_MIN = 15;

const OPEN_MIN_OF_DAY = OPEN_HOUR * 60 + OPEN_MIN;   // 585
const CLOSE_MIN_OF_DAY = CLOSE_HOUR * 60 + CLOSE_MIN; // 1095
const WORKDAY_SECONDS = (CLOSE_MIN_OF_DAY - OPEN_MIN_OF_DAY) * 60; // 30,600 sec (8.5 hours)

// Convert any Date/timestamp/ISO into UTC Date
function toDate(input) {
  if (input instanceof Date) return new Date(input.getTime());
  if (typeof input === 'number') {
    // Support both seconds (10-digit epoch) and milliseconds (13-digit)
    return new Date(input < 1e12 ? input * 1000 : input);
  }
  return new Date(input);
}

// Extract IST calendar components using UTC methods on shifted timestamp (100% OS-timezone independent)
function toIstParts(dateInput) {
  const d = toDate(dateInput);
  const shifted = new Date(d.getTime() + IST_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth(); // 0-indexed
  const day = shifted.getUTCDate();
  const dow = shifted.getUTCDay(); // 0 = Sunday .. 6 = Saturday
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const second = shifted.getUTCSeconds();
  const ms = shifted.getUTCMilliseconds();
  const dateKey = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { year, month, day, dow, hour, minute, second, ms, dateKey };
}

// Build exact UTC Date from IST (year, monthIndex, day, hour, minute, second)
function fromIstParts(year, month, day, hour = 0, minute = 0, second = 0, ms = 0) {
  return new Date(Date.UTC(year, month, day, hour, minute, second, ms) - IST_OFFSET_MS);
}

// Format a UTC Date into a clean IST string for logs/UI
function formatIst(dateInput) {
  const p = toIstParts(dateInput);
  const h12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  const ampm = p.hour >= 12 ? 'PM' : 'AM';
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${days[p.dow]}, ${p.day} ${months[p.month]} ${p.year}, ${h12}:${String(p.minute).padStart(2, '0')} ${ampm} IST`;
}

/**
 * Normalize holiday list into fast lookup maps keyed by YYYY-MM-DD (IST date).
 * Supports rows from public.office_holidays or lightweight test objects.
 */
function buildHolidayMaps(holidays = []) {
  const holidayMap = new Map();
  const specialWorkMap = new Map();
  for (const h of holidays || []) {
    if (!h || h.is_active === false) continue;
    const rawDate = h.holiday_date || h.date;
    if (!rawDate) continue;
    const key = typeof rawDate === 'string'
      ? rawDate.slice(0, 10)
      : toIstParts(rawDate).dateKey;
    const type = h.holiday_type || h.type || 'public_holiday';
    if (type === 'special_working_day') {
      specialWorkMap.set(key, h);
    } else {
      holidayMap.set(key, h);
    }
  }
  return { holidayMap, specialWorkMap };
}

/**
 * 5. isPublicHoliday(date, holidays)
 * Returns the matching active holiday object (or null if not a public/local holiday).
 */
function isPublicHoliday(dateInput, holidays = []) {
  const { dateKey } = toIstParts(dateInput);
  const { holidayMap, specialWorkMap } = buildHolidayMaps(holidays);
  if (specialWorkMap.has(dateKey)) return null;
  return holidayMap.get(dateKey) || null;
}

function isWorkingDayIst(year, month, day, maps) {
  const probe = fromIstParts(year, month, day, 12, 0, 0);
  const p = toIstParts(probe);
  if (maps.specialWorkMap.has(p.dateKey)) return true;
  if (maps.holidayMap.has(p.dateKey)) return false;
  if (p.dow === 0) return false; // Sunday weekly holiday
  return true;
}

/**
 * 2. getNextWorkingTime(date, holidays)
 * - If date is inside active working hours [09:45, 18:15) on a working day, returns date unchanged.
 * - Otherwise returns the exact UTC Date of the next office opening (09:45 AM IST).
 */
function getNextWorkingTime(dateInput, holidays = []) {
  const d = toDate(dateInput);
  const maps = buildHolidayMaps(holidays);
  const p = toIstParts(d);

  const todayOpen = fromIstParts(p.year, p.month, p.day, OPEN_HOUR, OPEN_MIN, 0, 0);
  const todayClose = fromIstParts(p.year, p.month, p.day, CLOSE_HOUR, CLOSE_MIN, 0, 0);

  if (isWorkingDayIst(p.year, p.month, p.day, maps)) {
    if (d.getTime() < todayOpen.getTime()) return todayOpen;
    if (d.getTime() >= todayOpen.getTime() && d.getTime() < todayClose.getTime()) return d;
  }

  // Advance day by day in IST until a working day is found (safety cap: 366 days)
  for (let offset = 1; offset <= 366; offset++) {
    const candidate = fromIstParts(p.year, p.month, p.day + offset, OPEN_HOUR, OPEN_MIN, 0, 0);
    const cp = toIstParts(candidate);
    if (isWorkingDayIst(cp.year, cp.month, cp.day, maps)) {
      return candidate;
    }
  }
  throw new Error('Could not find a working day within 366 days; check holiday calendar.');
}

/**
 * 4. isOfficeOpen(date, holidays)
 * Returns { open, reason, currentIst, closesAt, nextOpeningAt, holidayName }.
 */
function isOfficeOpen(dateInput = new Date(), holidays = []) {
  const d = toDate(dateInput);
  const maps = buildHolidayMaps(holidays);
  const p = toIstParts(d);
  const todayOpen = fromIstParts(p.year, p.month, p.day, OPEN_HOUR, OPEN_MIN, 0, 0);
  const todayClose = fromIstParts(p.year, p.month, p.day, CLOSE_HOUR, CLOSE_MIN, 0, 0);
  const hol = isPublicHoliday(d, holidays);

  if (isWorkingDayIst(p.year, p.month, p.day, maps) && d.getTime() >= todayOpen.getTime() && d.getTime() < todayClose.getTime()) {
    return {
      open: true,
      reason: maps.specialWorkMap.has(p.dateKey) ? 'Special Working Day (Open)' : 'Office Open (Mon-Sat, 9:45 AM - 6:15 PM IST)',
      currentIst: formatIst(d),
      closesAt: todayClose.toISOString(),
      closesAtIst: formatIst(todayClose),
      nextOpeningAt: null,
      holidayName: null
    };
  }

  const nextOpen = getNextWorkingTime(d, holidays);
  let reason = 'Outside Office Hours (9:45 AM - 6:15 PM IST)';
  if (hol) reason = `Public Holiday: ${hol.holiday_name || hol.name}`;
  else if (p.dow === 0) reason = 'Weekly Holiday (Sunday)';

  return {
    open: false,
    reason,
    currentIst: formatIst(d),
    closesAt: null,
    nextOpeningAt: nextOpen.toISOString(),
    nextOpeningAtIst: formatIst(nextOpen),
    holidayName: hol ? (hol.holiday_name || hol.name) : null
  };
}

/**
 * 1. calculateBusinessDeadline(startDate, slaHours, holidays)
 * Computes the exact UTC deadline after `slaHours` (supports fractional hours) of working time.
 * Never consumes SLA time outside 09:45-18:15 IST, on Sundays, or on public/local holidays.
 */
function calculateBusinessDeadline(startDate, slaHours, holidays = []) {
  const hours = Number(slaHours);
  if (!Number.isFinite(hours) || hours < 0) {
    throw new Error(`Invalid slaHours: ${slaHours}`);
  }
  const maps = buildHolidayMaps(holidays);
  let cursor = getNextWorkingTime(startDate, holidays);
  let remainingMs = Math.round(hours * 3600 * 1000);

  if (remainingMs === 0) return cursor;

  let guard = 0;
  while (remainingMs > 0 && guard < 1000) {
    guard++;
    const p = toIstParts(cursor);
    const dayClose = fromIstParts(p.year, p.month, p.day, CLOSE_HOUR, CLOSE_MIN, 0, 0);
    const availableMs = dayClose.getTime() - cursor.getTime();

    if (remainingMs <= availableMs) {
      return new Date(cursor.getTime() + remainingMs);
    }

    remainingMs -= availableMs;
    // Move to 09:45 AM IST on the next working day
    let found = false;
    for (let offset = 1; offset <= 366; offset++) {
      const nextOpen = fromIstParts(p.year, p.month, p.day + offset, OPEN_HOUR, OPEN_MIN, 0, 0);
      const np = toIstParts(nextOpen);
      if (isWorkingDayIst(np.year, np.month, np.day, maps)) {
        cursor = nextOpen;
        found = true;
        break;
      }
    }
    if (!found) throw new Error('Unable to find next working day while calculating SLA deadline.');
  }
  return cursor;
}

/**
 * 6. getBusinessTimeElapsed(startDate, nowDate, holidays)
 * Returns exact working seconds elapsed between startDate and nowDate (>= 0).
 */
function getBusinessTimeElapsed(startDate, nowDate, holidays = []) {
  const start = toDate(startDate);
  const end = toDate(nowDate);
  if (end.getTime() <= start.getTime()) return 0;

  const maps = buildHolidayMaps(holidays);
  let cursor = getNextWorkingTime(start, holidays);
  if (cursor.getTime() >= end.getTime()) return 0;

  let elapsedMs = 0;
  let guard = 0;
  while (cursor.getTime() < end.getTime() && guard < 1000) {
    guard++;
    const p = toIstParts(cursor);
    const dayClose = fromIstParts(p.year, p.month, p.day, CLOSE_HOUR, CLOSE_MIN, 0, 0);
    const segmentEnd = Math.min(dayClose.getTime(), end.getTime());
    if (segmentEnd > cursor.getTime()) {
      elapsedMs += segmentEnd - cursor.getTime();
    }
    if (end.getTime() <= dayClose.getTime()) break;

    let found = false;
    for (let offset = 1; offset <= 366; offset++) {
      const nextOpen = fromIstParts(p.year, p.month, p.day + offset, OPEN_HOUR, OPEN_MIN, 0, 0);
      const np = toIstParts(nextOpen);
      if (isWorkingDayIst(np.year, np.month, np.day, maps)) {
        cursor = nextOpen;
        found = true;
        break;
      }
    }
    if (!found) break;
  }
  return Math.round(elapsedMs / 1000);
}

/**
 * 3. getRemainingBusinessSeconds(nowDate, dueDate, holidays)
 * Positive seconds left until dueDate (in working time), or negative working seconds overdue.
 */
function getRemainingBusinessSeconds(nowDate, dueDate, holidays = []) {
  const now = toDate(nowDate);
  const due = toDate(dueDate);
  if (now.getTime() <= due.getTime()) {
    return getBusinessTimeElapsed(now, due, holidays);
  }
  return -getBusinessTimeElapsed(due, now, holidays);
}

// Helper: load active holidays from PostgreSQL (gracefully returns [] if table not yet migrated)
async function loadHolidaysFromDb(db) {
  try {
    const r = await db.query(
      'SELECT id, holiday_date, holiday_name, holiday_type, scope, source_reference, is_active FROM public.office_holidays WHERE is_active = TRUE ORDER BY holiday_date ASC'
    );
    return r.rows;
  } catch {
    return [];
  }
}

module.exports = {
  IST_OFFSET_MIN,
  WORKDAY_SECONDS,
  toDate,
  toIstParts,
  fromIstParts,
  formatIst,
  calculateBusinessDeadline,
  getNextWorkingTime,
  getRemainingBusinessSeconds,
  isOfficeOpen,
  isPublicHoliday,
  getBusinessTimeElapsed,
  loadHolidaysFromDb
};
