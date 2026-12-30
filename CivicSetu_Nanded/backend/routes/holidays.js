/**
 * CivicSetu — Holiday Calendar & Open-Ticket SLA Migration API Routes
 * All mutations require auth('senior') + adminGateway.
 */

const businessSla = require('../services/businessSla');
const sec = require('../security');

const VALID_TYPES = new Set(['public_holiday', 'local_holiday', 'special_working_day']);
const VALID_SCOPES = new Set(['Maharashtra', 'Nanded', 'India']);

function attachHolidayRoutes(app, pool, { auth, gateway, tx, changed, audit, handleDbError }) {
  app.use('/api/holidays', (req, res, next) => (req.method === 'GET' ? next() : gateway(req, res, next)));
  app.use('/api/sla/migrate-open', gateway);

  // 1. Read calendar + live office status (available to all authenticated users)
  app.get('/api/holidays', auth(), async (_req, res) => {
    try {
      const [allRes, histRes] = await Promise.all([
        pool.query('SELECT * FROM public.office_holidays ORDER BY holiday_date ASC'),
        pool.query('SELECT * FROM public.office_holiday_history ORDER BY created_at DESC LIMIT 30')
      ]);
      const active = allRes.rows.filter((h) => h.is_active);
      const todayKey = businessSla.toIstParts(new Date()).dateKey;
      const upcoming = active.filter((h) => String(h.holiday_date).slice(0, 10) >= todayKey);
      const officeStatus = businessSla.isOfficeOpen(new Date(), active);

      return res.json({
        ok: true,
        officeStatus,
        upcomingHolidays: upcoming,
        holidays: allRes.rows,
        history: histRes.rows,
        calendarStatus: active.length > 0
          ? `${active.length} active calendar entries (admin-verified, Asia/Kolkata)`
          : 'No custom holidays configured yet (Mon-Sat 9:45 AM - 6:15 PM IST, Sundays off)'
      });
    } catch (err) {
      return handleDbError(res, err, 'Could not load holiday calendar.');
    }
  });

  // 2. Add a verified holiday or special working day (Senior / Commissioner only)
  app.post('/api/holidays', auth('senior'), async (req, res) => {
    const b = req.body || {};
    const dateStr = String(b.holiday_date || '').trim();
    const name = sec.text(b.holiday_name, 120);
    const type = String(b.holiday_type || 'public_holiday').trim();
    const scope = String(b.scope || 'Maharashtra').trim();
    const sourceRef = sec.text(b.source_reference, 200) || 'Admin-verified official gazette';

    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      return res.status(400).json({ ok: false, error: 'holiday_date must be YYYY-MM-DD.' });
    }
    if (!name || name.length < 2) {
      return res.status(400).json({ ok: false, error: 'holiday_name is required.' });
    }
    if (!VALID_TYPES.has(type)) {
      return res.status(400).json({ ok: false, error: 'holiday_type must be public_holiday, local_holiday, or special_working_day.' });
    }
    if (!VALID_SCOPES.has(scope)) {
      return res.status(400).json({ ok: false, error: 'scope must be Maharashtra, Nanded, or India.' });
    }

    try {
      const actor = `${req.user.staff_id || req.user.name}`;
      const row = await tx(async (db) => {
        const ins = await db.query(
          `INSERT INTO public.office_holidays (holiday_date, holiday_name, holiday_type, scope, source_reference, is_active, created_by)
           VALUES ($1, $2, $3, $4, $5, TRUE, $6)
           RETURNING *`,
          [dateStr, name, type, scope, sourceRef, actor]
        );
        const h = ins.rows[0];
        await db.query(
          `INSERT INTO public.office_holiday_history (holiday_id, holiday_date, holiday_name, holiday_type, scope, action, changed_by, note)
           VALUES ($1, $2, $3, $4, $5, 'CREATED', $6, $7)`,
          [h.id, dateStr, name, type, scope, actor, sourceRef]
        );
        return h;
      });
      if (audit) audit(`user:${req.user.id}`, 'HOLIDAY_ADDED', `${dateStr} ${name} (${type}/${scope})`);
      changed();
      return res.status(201).json({ ok: true, holiday: row });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ ok: false, error: `A calendar entry already exists for ${dateStr} (${scope}). Edit the existing entry instead.` });
      }
      return handleDbError(res, err, 'Could not save holiday entry.');
    }
  });

  // 3. Update or toggle active state of an existing holiday while preserving history
  app.patch('/api/holidays/:id', auth('senior'), async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ ok: false, error: 'Invalid holiday ID.' });
    const b = req.body || {};
    try {
      const actor = `${req.user.staff_id || req.user.name}`;
      const updated = await tx(async (db) => {
        const cur = (await db.query('SELECT * FROM public.office_holidays WHERE id = $1 FOR UPDATE', [id])).rows[0];
        if (!cur) return null;
        const name = b.holiday_name !== undefined ? sec.text(b.holiday_name, 120) : cur.holiday_name;
        const type = b.holiday_type !== undefined ? String(b.holiday_type).trim() : cur.holiday_type;
        const scope = b.scope !== undefined ? String(b.scope).trim() : cur.scope;
        const isActive = b.is_active !== undefined ? Boolean(b.is_active) : cur.is_active;
        const sourceRef = b.source_reference !== undefined ? sec.text(b.source_reference, 200) : cur.source_reference;
        if (!VALID_TYPES.has(type) || !VALID_SCOPES.has(scope) || !name) {
          throw Object.assign(new Error('Invalid holiday update fields.'), { statusCode: 400 });
        }
        const upd = (await db.query(
          `UPDATE public.office_holidays
           SET holiday_name = $2, holiday_type = $3, scope = $4, source_reference = $5, is_active = $6, updated_at = NOW()
           WHERE id = $1 RETURNING *`,
          [id, name, type, scope, sourceRef, isActive]
        )).rows[0];
        const action = isActive === cur.is_active ? 'UPDATED' : (isActive ? 'REACTIVATED' : 'DEACTIVATED');
        await db.query(
          `INSERT INTO public.office_holiday_history (holiday_id, holiday_date, holiday_name, holiday_type, scope, action, changed_by, note)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [id, upd.holiday_date, upd.holiday_name, upd.holiday_type, upd.scope, action, actor, sourceRef]
        );
        return upd;
      });
      if (!updated) return res.status(404).json({ ok: false, error: 'Holiday entry not found.' });
      if (audit) audit(`user:${req.user.id}`, 'HOLIDAY_UPDATED', `id=${id} ${updated.holiday_name}`);
      changed();
      return res.json({ ok: true, holiday: updated });
    } catch (err) {
      if (err.statusCode === 400) return res.status(400).json({ ok: false, error: err.message });
      return handleDbError(res, err, 'Could not update holiday entry.');
    }
  });

  // 4. Transparently migrate already-open legacy tickets to business-hours SLA (never touches completed history)
  app.post('/api/sla/migrate-open', auth('senior'), async (req, res) => {
    try {
      const migrated = await tx(async (db) => {
        const holidays = await businessSla.loadHolidaysFromDb(db);
        const open = (await db.query(
          `SELECT * FROM public.tickets
           WHERE archived_at IS NULL
             AND status NOT IN ('Verified Fixed', 'Resolved')
             AND (sla_start_at IS NULL OR due_at IS NULL)
           FOR UPDATE`
        )).rows;
        const out = [];
        for (const t of open) {
          const submittedAt = t.created_at ? new Date(t.created_at) : new Date(Number(t.created_at_epoch) * 1000);
          const slaHours = Number(t.sla_hours || ((t.orig_sla || t.sla_total_sec || 86400) / 3600));
          const slaStartAt = businessSla.getNextWorkingTime(submittedAt, holidays);
          const newDueAt = businessSla.calculateBusinessDeadline(submittedAt, slaHours, holidays);
          const prevDue = t.due_at
            ? new Date(t.due_at).toISOString()
            : new Date((Number(t.created_at_epoch) + Number(t.sla_total_sec || 86400)) * 1000).toISOString();
          const hist = Array.isArray(t.deadline_history) ? [...t.deadline_history] : [];
          hist.push({
            at: new Date().toISOString(),
            previousDueAt: prevDue,
            newDueAt: newDueAt.toISOString(),
            reason: 'Migrated from continuous 24h SLA to official business-hours SLA (Mon-Sat 9:45 AM - 6:15 PM IST)'
          });
          const timeline = [...(Array.isArray(t.timeline) ? t.timeline : []), ['Just now', `SLA migrated to business hours: due ${businessSla.formatIst(newDueAt)}`]];
          await db.query(
            `UPDATE public.tickets
             SET sla_start_at = $2, sla_hours = $3, due_at = $4, deadline_history = $5::jsonb, timeline = $6::jsonb, updated_at = NOW()
             WHERE id = $1`,
            [t.id, slaStartAt, slaHours, newDueAt, JSON.stringify(hist), JSON.stringify(timeline)]
          );
          out.push({ id: t.complaint_id || t.id, previousDueAt: prevDue, newDueAt: newDueAt.toISOString(), newDueIst: businessSla.formatIst(newDueAt) });
        }
        return out;
      });
      changed();
      return res.json({ ok: true, migratedCount: migrated.length, migrated });
    } catch (err) {
      return handleDbError(res, err, 'Could not migrate open ticket deadlines.');
    }
  });
}

module.exports = { attachHolidayRoutes };
