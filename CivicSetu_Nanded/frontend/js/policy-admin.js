/**
 * CivicSetu Extension 01 — Commissioner Policy Management & Version Comparison Panel
 * Runs only on commissioner-dashboard.html (backend enforces auth('senior') + adminGateway).
 */
(() => {
  const $ = (id) => document.getElementById(id);
  const queryHistory = [];

  function session() {
    try { return JSON.parse(sessionStorage.getItem('ct_demo_user') || 'null'); } catch { return null; }
  }

  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function api(path, options = {}) {
    const s = session();
    if (!s || !s.token) throw new Error('Sign in as Municipal Commissioner first.');
    const headers = Object.assign({ 'Content-Type': 'application/json', Authorization: `Bearer ${s.token}` }, options.headers || {});
    const res = await fetch(`/api${path}`, Object.assign({}, options, { headers }));
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  function showStatus(msg, tone = 'emerald', detailsHtml = '') {
    const box = $('pol-status');
    if (!box) return;
    const styles = {
      emerald: 'bg-emerald-50 border-emerald-300 text-emerald-900',
      red: 'bg-red-50 border-red-300 text-red-900',
      amber: 'bg-amber-50 border-amber-300 text-amber-900'
    };
    box.className = `p-3 rounded-xl border text-sm ${styles[tone] || styles.emerald}`;
    box.innerHTML = `<p class="font-semibold">${esc(msg)}</p>${detailsHtml}`;
    box.classList.remove('hidden');
  }

  async function refreshPolicyAdmin() {
    const s = session();
    if (!s || s.role !== 'senior') return;
    try {
      const [actRes, verRes] = await Promise.all([api('/policy/active'), api('/policy/versions')]);
      if (!actRes.ok || !verRes.ok) return;

      const act = actRes.data;
      const ver = verRes.data;
      const v = act.version || {};
      const counts = v.counts_json || {};

      $('pol-active-name').textContent = v.version_name || 'None';
      $('pol-active-badge').innerHTML = v.is_reconstructed
        ? '<span class="px-2 py-0.5 rounded-full text-xs font-bold bg-amber-100 text-amber-900">Reconstructed Baseline (Original V1 CSVs not in ZIP)</span>'
        : '<span class="px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-900">Official Snapshot Active</span>';
      $('pol-active-meta').textContent = `Departments: ${counts.departments ?? act.departments?.length ?? 0} · Categories: ${counts.categories ?? act.categories?.length ?? 0} · Local Rules: ${counts.localRules ?? act.localRulesCount ?? 0} · Fields: ${counts.fields ?? act.fields?.length ?? 0}`;

      // Preset buttons
      $('pol-presets').innerHTML = (ver.availablePresets || []).map((p) => {
        const label = p === 'V1_RECONSTRUCTED' ? 'Activate V1 (Baseline)' : `Activate ${p}`;
        return `<button data-pol-preset="${esc(p)}" class="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold">${esc(label)}</button>`;
      }).join('');

      // Invalid V3 test buttons
      $('pol-invalid-tests').innerHTML = (ver.availableInvalidV3Tests || []).map((f) =>
        `<button data-pol-invalid="${esc(f)}" class="px-3 py-1.5 rounded-lg bg-red-50 hover:bg-red-100 border border-red-300 text-red-900 text-xs font-semibold">Test ${esc(f)}</button>`
      ).join('');

      // Version history table
      $('pol-version-rows').innerHTML = (ver.versions || []).map((row) => `
        <tr class="border-b text-xs">
          <td class="p-2 font-semibold">${esc(row.version_name)} ${row.is_active ? '<span class="ml-1 px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800">ACTIVE</span>' : ''}</td>
          <td class="p-2">${esc(row.source_label)}</td>
          <td class="p-2">${esc(row.activated_by)}</td>
          <td class="p-2">${row.activated_at ? new Date(row.activated_at).toLocaleString() : '—'}</td>
          <td class="p-2 font-mono text-slate-500">${esc(String(row.snapshot_hash || '').slice(0, 12))}</td>
        </tr>
      `).join('') || '<tr><td colspan="5" class="p-3 text-slate-500 text-xs">No versions recorded yet.</td></tr>';

      // Validation error logs
      $('pol-error-rows').innerHTML = (ver.validationLogs || []).map((e) => `
        <tr class="border-b text-xs">
          <td class="p-2 font-semibold text-red-800">${esc(e.version_name)}</td>
          <td class="p-2 font-mono">${esc(e.file_name)}</td>
          <td class="p-2 font-bold">${e.row_number ?? '—'}</td>
          <td class="p-2 font-mono">${esc(e.error_code)}</td>
          <td class="p-2">${esc(e.error_cause)}</td>
        </tr>
      `).join('') || '<tr><td colspan="5" class="p-3 text-slate-500 text-xs">No validation failures logged yet.</td></tr>';
    } catch (err) {
      showStatus(err.message, 'red');
    }
  }

  async function runActivation(body) {
    try {
      const { ok, data } = await api('/policy/activate', { method: 'POST', body: JSON.stringify(body) });
      if (!ok) {
        const list = (data.validationErrors || [])
          .map((e) => `<li><b>${esc(e.file)} (Row ${esc(e.row)})</b> [${esc(e.code)}]: ${esc(e.cause)}</li>`)
          .join('');
        showStatus(data.error || 'Policy update rejected.', 'red', list ? `<ul class="list-disc pl-5 mt-1 space-y-0.5 text-xs">${list}</ul>` : '');
        await refreshPolicyAdmin();
        return;
      }
      if (data.alreadyActive) {
        showStatus(data.message, 'amber');
      } else {
        const ch = (data.changes || [])
          .map((c) => `<li><b>${esc(c.ticketId)}</b> (${esc(c.categoryId)}/${esc(c.taluka)}): Dept ${esc(c.previousDepartment)} → <b>${esc(c.newDepartment)}</b> | Due ${esc(c.previousDueDate || '—')} → <b>${esc(c.newDueDate)}</b> | Human Review: <b>${c.requiresHumanReview ? 'YES' : 'NO'}</b>${c.missingFields.length ? ` | Missing: <b>${esc(c.missingFields.join(', '))}</b>` : ''}</li>`)
          .join('');
        showStatus(
          `Activated ${data.version?.version_name} atomically (${data.reevaluatedCount} open complaint(s) re-evaluated; completed history untouched).`,
          'emerald',
          ch ? `<ul class="list-disc pl-5 mt-1 space-y-0.5 text-xs">${ch}</ul>` : ''
        );
      }
      await refreshPolicyAdmin();
      if (typeof window.load === 'function') await window.load();
    } catch (err) {
      showStatus(err.message, 'red');
    }
  }

  async function runEvaluate() {
    const cid = ($('pol-q-cat').value || 'C001').trim();
    const taluka = ($('pol-q-taluka').value || 'Nanded').trim();
    const sub = ($('pol-q-date').value || '2026-12-29').trim();
    let answers = {};
    try {
      answers = JSON.parse($('pol-q-answers').value || '{}');
    } catch {
      showStatus('answers_json must be valid JSON (e.g. {}).', 'red');
      return;
    }
    const { ok, data } = await api('/policy/evaluate', {
      method: 'POST',
      body: JSON.stringify({ category_id: cid, taluka, submitted_on: sub, reference_date: '2026-12-29', answers_json: answers })
    });
    if (!ok) {
      showStatus(data.error || 'Evaluation failed.', 'red');
      return;
    }
    queryHistory.unshift(data);
    $('pol-compare-rows').innerHTML = queryHistory.slice(0, 10).map((r) => `
      <tr class="border-b text-xs">
        <td class="p-2 font-bold">${esc(r.policy_version)}</td>
        <td class="p-2">${esc(r.category_id)} · ${esc(r.taluka)}</td>
        <td class="p-2">${esc(r.department_id)} ${esc(r.department_name)}<br><span class="text-slate-500">${esc(r.duty_officer)}</span></td>
        <td class="p-2">${esc(r.sla_days)}d → <b>${esc(r.due_date)}</b></td>
        <td class="p-2">${(r.required_fields || []).map((f) => esc(f.field_id)).join(', ') || 'None'}${r.missing_fields?.length ? `<br><span class="text-amber-700">Missing: ${esc(r.missing_fields.join(', '))}</span>` : ''}</td>
        <td class="p-2">${r.requires_human_review ? '<span class="text-amber-800 font-bold">YES</span>' : 'No'}${r.identity_protected ? ' · Protected' : ''}</td>
        <td class="p-2">${esc(r.evidence_mode)} · ${esc(r.escalation_hours)}h</td>
      </tr>
    `).join('');
  }

  function readFileText(inputEl) {
    return new Promise((resolve, reject) => {
      const f = inputEl && inputEl.files && inputEl.files[0];
      if (!f) return resolve('');
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error(`Failed to read ${f.name}`));
      reader.readAsText(f);
    });
  }

  function wire() {
    const secEl = $('policy-admin-section');
    if (!secEl) return;

    $('pol-presets').onclick = (e) => {
      const b = e.target.closest('[data-pol-preset]');
      if (b) runActivation({ preset: b.dataset.polPreset });
    };
    $('pol-invalid-tests').onclick = (e) => {
      const b = e.target.closest('[data-pol-invalid]');
      if (b) runActivation({ invalidV3File: b.dataset.polInvalid });
    };
    $('pol-eval-btn').onclick = runEvaluate;
    $('pol-upload-form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const [departmentsCsv, masterCsv, localRulesCsv, fieldsCsv] = await Promise.all([
          readFileText($('pol-f-dept')),
          readFileText($('pol-f-master')),
          readFileText($('pol-f-local')),
          readFileText($('pol-f-fields'))
        ]);
        await runActivation({
          versionName: $('pol-f-ver').value.trim(),
          departmentsCsv,
          masterCsv,
          localRulesCsv,
          fieldsCsv
        });
      } catch (err) {
        showStatus(err.message, 'red');
      }
    };
    refreshPolicyAdmin();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
})();
