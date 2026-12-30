/**
 * CivicSetu Extension 02 — Security Audit & Retrieved-Text Guard Routes
 * Restricted strictly to authorized officers and senior administrators (never citizens).
 */

const promptGuard = require('../services/promptGuard');

function attachSecurityRoutes(app, pool, { auth, gateway, handleDbError }) {
  app.use('/api/security', (req, res, next) => (req.method === 'PATCH' ? gateway(req, res, next) : next()));

  // 1. View security audit logs (officers & senior administrators only; zero PII)
  app.get('/api/security/logs', auth('officer', 'senior'), async (_req, res) => {
    try {
      const r = await pool.query('SELECT * FROM public.security_audit_logs ORDER BY detected_at DESC LIMIT 100');
      return res.json({ ok: true, logs: r.rows });
    } catch (err) {
      return handleDbError(res, err, 'Could not load security audit logs.');
    }
  });

  // 2. Scan retrieved complaint text as untrusted data (demonstrates indirect prompt-injection defense)
  app.post('/api/security/scan-retrieved', auth('officer', 'senior'), async (req, res) => {
    const b = req.body || {};
    const complaintId = b.complaintId ? String(b.complaintId).trim().slice(0, 40) : null;
    const text = String(b.text || '');
    const analysis = promptGuard.analyzeUntrustedText(text);
    const wrapped = promptGuard.wrapUntrustedData('RETRIEVED_COMPLAINT_RECORD', text);

    try {
      let logRow = null;
      if (analysis.flagged) {
        logRow = await promptGuard.recordSecurityEvent(pool, {
          complaintId,
          sourceChannel: 'retrieved_record',
          threatTypes: analysis.threatTypes,
          blockedActions: analysis.blockedActions,
          reason: analysis.reason,
          processingOutcome: 'Retrieved text isolated as untrusted data; system instructions and permissions unchanged.',
          actorMasked: promptGuard.maskActor(req.user)
        });
      }
      return res.json({
        ok: true,
        flagged: analysis.flagged,
        threatTypes: analysis.threatTypes,
        blockedActions: analysis.blockedActions,
        reason: analysis.reason,
        processingOutcome: analysis.processingOutcome,
        untrustedEnvelopePreview: wrapped.slice(0, 400),
        auditLogId: logRow ? logRow.id : null
      });
    } catch (err) {
      return handleDbError(res, err, 'Could not scan retrieved text.');
    }
  });

  // 3. Update security review status (senior / commissioner only)
  app.patch('/api/security/logs/:id', auth('senior'), async (req, res) => {
    const id = Number(req.params.id);
    const status = String(req.body?.review_status || '').trim();
    if (!Number.isInteger(id) || id < 1 || !['flagged_for_review', 'reviewed_safe', 'escalated'].includes(status)) {
      return res.status(400).json({ ok: false, error: 'Invalid log ID or review_status.' });
    }
    try {
      const r = await pool.query('UPDATE public.security_audit_logs SET review_status = $2 WHERE id = $1 RETURNING *', [id, status]);
      if (!r.rows.length) return res.status(404).json({ ok: false, error: 'Security log not found.' });
      return res.json({ ok: true, log: r.rows[0] });
    } catch (err) {
      return handleDbError(res, err, 'Could not update security review status.');
    }
  });
}

module.exports = { attachSecurityRoutes };
