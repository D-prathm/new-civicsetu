/**
 * CivicSetu Extension 01 — Policy Management & Schema API Routes
 * All administrative routes enforce backend auth('senior') + adminGateway.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const policyEngine = require('../services/policyEngine');
const sec = require('../security');

const SNAPSHOTS_DIR = path.join(__dirname, '../../data/policy_snapshots');
const NANDED_TALUKAS = [
  'Ardhapur', 'Bhokar', 'Biloli', 'Degloor', 'Dharmabad', 'Hadgaon',
  'Himayatnagar', 'Kandhar', 'Kinwat', 'Loha', 'Mahur', 'Mudkhed',
  'Mukhed', 'Naigaon', 'Nanded', 'Umri'
];
const ALLOWED_INVALID_V3 = new Set([
  'duplicate_id.csv',
  'unknown_department.csv',
  'unknown_field.csv',
  'unsafe_closure.csv'
]);

function loadPresetCsvs(preset) {
  if (preset === 'V1_RECONSTRUCTED') {
    const v2DeptPath = path.join(SNAPSHOTS_DIR, 'V2', 'department_directory.csv');
    const v2DeptCsv = fs.existsSync(v2DeptPath) ? fs.readFileSync(v2DeptPath, 'utf8') : null;
    return {
      ...policyEngine.buildReconstructedV1Csvs(v2DeptCsv),
      sourceLabel: 'reconstructed_v1'
    };
  }
  if (['V2', 'V3', 'V4'].includes(preset)) {
    const folder = path.join(SNAPSHOTS_DIR, preset);
    if (!fs.existsSync(folder)) {
      throw new Error(`Bundled snapshot folder "${preset}" is not present on disk.`);
    }
    return {
      ...policyEngine.readSnapshotFolder(folder, preset),
      isReconstructed: false,
      sourceLabel: `preset:${preset}`
    };
  }
  throw new Error(`Unknown policy preset "${preset}".`);
}

function loadInvalidV3TempCopy(invalidFileName) {
  if (!ALLOWED_INVALID_V3.has(invalidFileName)) {
    throw new Error(`Unknown invalid_V3 test file "${invalidFileName}".`);
  }
  const v3Dir = path.join(SNAPSHOTS_DIR, 'V3');
  const badMasterPath = path.join(SNAPSHOTS_DIR, 'invalid_V3', invalidFileName);
  if (!fs.existsSync(v3Dir) || !fs.existsSync(badMasterPath)) {
    throw new Error('Supplied V3 or invalid_V3 test files are missing.');
  }
  // Copy V3 to an isolated temporary folder; never modify supplied folders
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'civicsetu-invalid-v3-'));
  try {
    for (const f of ['department_directory.csv', 'fields.csv', 'local_rules.csv']) {
      fs.copyFileSync(path.join(v3Dir, f), path.join(tmpDir, f));
    }
    fs.copyFileSync(badMasterPath, path.join(tmpDir, 'grievance_category_master.csv'));
    return {
      ...policyEngine.readSnapshotFolder(tmpDir, `V3_TEST_${invalidFileName}`),
      isReconstructed: false,
      sourceLabel: `invalid_V3:${invalidFileName}`
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function ensureBaselinePolicy(pool) {
  const existing = await policyEngine.loadActiveSnapshotFromDb(pool);
  if (existing) return existing;
  const v1 = loadPresetCsvs('V1_RECONSTRUCTED');
  await policyEngine.activatePolicySnapshot(pool, v1, 'system:bootstrap');
  return policyEngine.loadActiveSnapshotFromDb(pool);
}

function attachPolicyRoutes(app, pool, { auth, gateway, tx, ledger, view, changed, audit, handleDbError }) {
  app.use('/api/policy/activate', gateway);
  app.use('/api/policy/versions', gateway);

  // 1. Active policy schema & categories (used by citizen form + dashboards)
  app.get('/api/policy/active', auth(), async (_req, res) => {
    try {
      const snap = await ensureBaselinePolicy(pool);
      return res.json({
        ok: true,
        version: snap.version,
        talukas: NANDED_TALUKAS,
        departments: snap.departments,
        categories: snap.categories,
        fields: snap.fields,
        localRulesCount: snap.localRules.length
      });
    } catch (err) {
      return handleDbError(res, err, 'Could not load active policy snapshot.');
    }
  });

  // 2. Version activation log & validation failure history (Senior / Commissioner only)
  app.get('/api/policy/versions', auth('senior'), async (_req, res) => {
    try {
      await ensureBaselinePolicy(pool);
      const [versions, validationLogs] = await Promise.all([
        pool.query('SELECT * FROM public.policy_versions ORDER BY activated_at DESC LIMIT 50'),
        pool.query('SELECT * FROM public.policy_validation_logs ORDER BY created_at DESC LIMIT 50')
      ]);
      const presets = ['V1_RECONSTRUCTED'];
      for (const v of ['V2', 'V3', 'V4']) {
        if (fs.existsSync(path.join(SNAPSHOTS_DIR, v, 'grievance_category_master.csv'))) presets.push(v);
      }
      const invalidTests = Array.from(ALLOWED_INVALID_V3).filter((f) =>
        fs.existsSync(path.join(SNAPSHOTS_DIR, 'invalid_V3', f))
      );
      return res.json({
        ok: true,
        versions: versions.rows,
        validationLogs: validationLogs.rows,
        availablePresets: presets,
        availableInvalidV3Tests: invalidTests
      });
    } catch (err) {
      return handleDbError(res, err, 'Could not load policy version history.');
    }
  });

  // 3. Atomic live policy activation (Senior / Commissioner only)
  app.post('/api/policy/activate', auth('senior'), async (req, res) => {
    const b = req.body || {};
    let payload;
    try {
      if (b.invalidV3File) {
        payload = loadInvalidV3TempCopy(String(b.invalidV3File).trim());
      } else if (b.preset) {
        payload = loadPresetCsvs(String(b.preset).trim());
      } else {
        const versionName = sec.text(b.versionName, 80);
        if (!versionName || !b.departmentsCsv || !b.masterCsv) {
          return res.status(400).json({
            ok: false,
            error: 'Provide either a preset (V1_RECONSTRUCTED/V2/V3/V4), invalidV3File, or versionName + all 4 CSV files.'
          });
        }
        payload = {
          versionName,
          departmentsCsv: String(b.departmentsCsv),
          masterCsv: String(b.masterCsv),
          localRulesCsv: String(b.localRulesCsv || ''),
          fieldsCsv: String(b.fieldsCsv || ''),
          isReconstructed: false,
          sourceLabel: 'manual_upload'
        };
      }
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }

    try {
      const actor = `user:${req.user.id} (${req.user.staff_id || req.user.name})`;
      const result = await policyEngine.activatePolicySnapshot(pool, payload, actor, async (client, act, action, target) => {
        if (audit) await audit(act, action, target);
      });
      if (!result.ok) {
        return res.status(result.statusCode || 400).json(result);
      }
      if (!result.alreadyActive) changed();
      return res.status(200).json(result);
    } catch (err) {
      return handleDbError(res, err, 'Policy activation failed and was safely rolled back.');
    }
  });

  // 4. Live "Repeat Same Query" evaluator against active policy (read-only)
  app.post('/api/policy/evaluate', auth(), async (req, res) => {
    try {
      const snap = await ensureBaselinePolicy(pool);
      const index = policyEngine.buildSnapshotIndex(snap);
      const b = req.body || {};
      const evaluation = policyEngine.evaluateCaseAgainstSnapshot(index, {
        category_id: b.category_id,
        taluka: b.taluka || 'Nanded',
        submitted_on: b.submitted_on || '2026-12-29',
        reference_date: b.reference_date || '2026-12-29',
        answers_json: b.answers_json || {}
      });
      if (!evaluation.ok) return res.status(400).json(evaluation);
      return res.json(evaluation);
    } catch (err) {
      return handleDbError(res, err, 'Could not evaluate query against active policy.');
    }
  });

  // 5. Per-ticket policy re-evaluation & escalation history
  app.get('/api/policy/ticket-history/:id', auth(), async (req, res) => {
    try {
      const ticketId = String(req.params.id || '').trim();
      const [hist, escs] = await Promise.all([
        pool.query('SELECT * FROM public.ticket_policy_history WHERE UPPER(ticket_id) = UPPER($1) ORDER BY created_at DESC LIMIT 50', [ticketId]),
        pool.query('SELECT * FROM public.ticket_escalation_events WHERE UPPER(ticket_id) = UPPER($1) ORDER BY created_at DESC LIMIT 50', [ticketId])
      ]);
      return res.json({ ok: true, policyHistory: hist.rows, escalationEvents: escs.rows });
    } catch (err) {
      return handleDbError(res, err, 'Could not load ticket policy history.');
    }
  });

  // 6. Citizen follow-up endpoint: supply ONLY missing/invalid dynamic intake answers without restarting
  app.patch('/api/complaints/:id/answers', auth('citizen'), async (req, res) => {
    const incoming = req.body && typeof req.body.answers === 'object' && !Array.isArray(req.body.answers) ? req.body.answers : null;
    if (!incoming) {
      return res.status(400).json({ ok: false, error: 'Provide an "answers" JSON object.' });
    }
    try {
      const out = await tx(async (db) => {
        const t = (await db.query('SELECT * FROM public.tickets WHERE UPPER(id) = UPPER($1) FOR UPDATE', [req.params.id])).rows[0];
        if (!t) return { code: 404, error: 'Complaint not found.' };
        if (t.reporter_user_id !== req.user.id) return { code: 403, error: 'You can only update missing answers on your own complaint.' };
        if (policyEngine.CLOSED_STATUSES.has(t.status)) return { code: 400, error: 'Completed complaints cannot be modified.' };

        const snap = await ensureBaselinePolicy(pool);
        const index = policyEngine.buildSnapshotIndex(snap);
        const mergedAnswers = Object.assign({}, t.answers_json || {}, incoming);
        const submittedIso = t.created_at ? new Date(t.created_at).toISOString().slice(0, 10) : new Date(Number(t.created_at_epoch) * 1000).toISOString().slice(0, 10);

        const ev = t.category_id
          ? policyEngine.evaluateCaseAgainstSnapshot(index, {
              category_id: t.category_id,
              taluka: t.taluka || 'Nanded',
              submitted_on: submittedIso,
              answers_json: mergedAnswers
            })
          : { ok: true, missing_fields: [], invalid_fields: [] };

        const msg = ev.missing_fields.length === 0 && ev.invalid_fields.length === 0
          ? 'Citizen provided all missing intake details'
          : `Citizen updated intake details (${ev.missing_fields.length} missing, ${ev.invalid_fields.length} invalid remaining)`;
        const updatedTimeline = [...(Array.isArray(t.timeline) ? t.timeline : []), ['Just now', msg]];

        const upd = await db.query(
          `UPDATE public.tickets
           SET answers_json = $2::jsonb,
               missing_fields = $3::jsonb,
               invalid_fields = $4::jsonb,
               timeline = $5::jsonb,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [t.id, JSON.stringify(mergedAnswers), JSON.stringify(ev.missing_fields || []), JSON.stringify(ev.invalid_fields || []), JSON.stringify(updatedTimeline)]
        );
        await ledger(db, t.id, t.hash, msg);
        return { ticket: view(upd.rows[0], req.user), evaluation: ev };
      });
      if (out.error) return res.status(out.code).json({ ok: false, error: out.error });
      changed();
      return res.json({ ok: true, ...out });
    } catch (err) {
      return handleDbError(res, err, 'Could not save follow-up answers.');
    }
  });
}

module.exports = {
  attachPolicyRoutes,
  ensureBaselinePolicy,
  loadPresetCsvs,
  loadInvalidV3TempCopy,
  NANDED_TALUKAS
};
