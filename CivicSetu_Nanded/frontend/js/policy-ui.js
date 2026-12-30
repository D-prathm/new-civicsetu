/**
 * CivicSetu Extension 01 — Dynamic Policy Schema & Follow-Up UI (Citizen / Main App)
 *
 * Keeps frontend/index.html untouched and cleanly enhances:
 *  1. Register Complaint form: dynamically renders Policy Category, Taluka, and
 *     active fields.csv intake questions (text, integer a..b, boolean, enum).
 *  2. Complaint Tracking view: displays active policy version, due date, human-review
 *     status, evidence mode, escalation window, and a "Provide Missing Details" form
 *     when a live schema update adds a new required field to an open complaint.
 */
(() => {
  let activePolicy = null;

  function getSession() {
    try { return JSON.parse(sessionStorage.getItem('ct_demo_user') || 'null'); } catch { return null; }
  }

  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function api(path, options = {}) {
    const s = getSession();
    if (!s || !s.token) return null;
    const headers = Object.assign({ 'Content-Type': 'application/json', Authorization: `Bearer ${s.token}` }, options.headers || {});
    const res = await fetch(`/api${path}`, Object.assign({}, options, { headers }));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function loadActivePolicy() {
    try {
      const data = await api('/policy/active');
      if (data && data.ok) {
        activePolicy = data;
        mountIntakePanel();
        renderDynamicFields();
        renderTrackingPolicyCard();
      }
    } catch (_e) {
      // User not signed in yet; will retry on login/state refresh
    }
  }

  function buildFieldInput(f, prefix, existingVal) {
    const id = `${prefix}-${f.field_id}`;
    const label = `<label for="${id}" class="block text-xs font-semibold text-slate-700 mb-1">${esc(f.prompt)} <span class="text-slate-400 font-normal">(${esc(f.field_id)} · ${esc(f.field_type)}${f.constraint_rule ? ` · ${esc(f.constraint_rule)}` : ''})</span></label>`;
    if (f.field_type === 'boolean') {
      const val = existingVal === true ? 'true' : existingVal === false ? 'false' : '';
      return `<div>${label}<select id="${id}" data-policy-field="${esc(f.field_id)}" data-field-type="boolean" class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white"><option value="">-- Select --</option><option value="true" ${val === 'true' ? 'selected' : ''}>Yes (true)</option><option value="false" ${val === 'false' ? 'selected' : ''}>No (false)</option></select></div>`;
    }
    if (f.field_type === 'enum') {
      const choices = (f.constraint_rule || '').split('|').map((x) => x.trim()).filter(Boolean);
      const opts = choices.map((c) => `<option value="${esc(c)}" ${existingVal === c ? 'selected' : ''}>${esc(c)}</option>`).join('');
      return `<div>${label}<select id="${id}" data-policy-field="${esc(f.field_id)}" data-field-type="enum" class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white"><option value="">-- Select --</option>${opts}</select></div>`;
    }
    if (f.field_type === 'integer') {
      const m = /^(-?\d+)\.\.(-?\d+)$/.exec(f.constraint_rule || '');
      const minAttr = m ? `min="${m[1]}" max="${m[2]}"` : '';
      return `<div>${label}<input id="${id}" type="number" step="1" ${minAttr} value="${existingVal !== undefined && existingVal !== null ? esc(existingVal) : ''}" data-policy-field="${esc(f.field_id)}" data-field-type="integer" class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white" placeholder="Enter whole number (${esc(f.constraint_rule || '')})"></div>`;
    }
    return `<div>${label}<input id="${id}" type="text" value="${existingVal !== undefined && existingVal !== null ? esc(existingVal) : ''}" data-policy-field="${esc(f.field_id)}" data-field-type="text" class="w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white" placeholder="Enter ${esc(f.prompt)}"></div>`;
  }

  function collectAnswers(container) {
    const out = {};
    if (!container) return out;
    container.querySelectorAll('[data-policy-field]').forEach((el) => {
      const fid = el.getAttribute('data-policy-field');
      const ftype = el.getAttribute('data-field-type');
      const raw = (el.value || '').trim();
      if (raw === '') return;
      if (ftype === 'boolean') out[fid] = raw === 'true';
      else if (ftype === 'integer') out[fid] = /^-?\d+$/.test(raw) ? Number(raw) : raw;
      else out[fid] = raw;
    });
    return out;
  }

  function mountIntakePanel() {
    if (!activePolicy) return;
    const catSelect = document.getElementById('in-category');
    if (!catSelect) return;
    let box = document.getElementById('policy-dynamic-intake');
    if (!box) {
      box = document.createElement('div');
      box.id = 'policy-dynamic-intake';
      box.className = 'mt-3 p-3.5 rounded-xl bg-indigo-50/70 border border-indigo-200 space-y-3';
      const parentGrid = catSelect.closest('label')?.parentElement || catSelect.parentElement;
      parentGrid.parentElement.insertBefore(box, parentGrid.nextSibling);
    }
    const verName = activePolicy.version?.version_name || 'V1';
    const catOpts = (activePolicy.categories || [])
      .map((c) => `<option value="${esc(c.category_id)}">${esc(c.category_id)} — ${esc(c.subcategory)} (${esc(c.responsible_department)})</option>`)
      .join('');
    const talukaOpts = (activePolicy.talukas || ['Nanded'])
      .map((t) => `<option value="${esc(t)}" ${t === 'Nanded' ? 'selected' : ''}>${esc(t)}</option>`)
      .join('');

    box.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-xs font-extrabold uppercase tracking-wide text-indigo-900">Live Policy Intake Schema</span>
        <span class="text-xs font-bold px-2.5 py-0.5 rounded-full bg-indigo-600 text-white">Active: ${esc(verName)}</span>
      </div>
      <div class="grid sm:grid-cols-2 gap-3">
        <label class="text-xs font-semibold text-slate-700">Policy Category ID
          <select id="policy-cat-id" class="mt-1 w-full border border-slate-300 rounded-lg px-2.5 py-2 text-sm bg-white font-normal">${catOpts}</select>
        </label>
        <label class="text-xs font-semibold text-slate-700">Taluka (Local Rules)
          <select id="policy-taluka" class="mt-1 w-full border border-slate-300 rounded-lg px-2.5 py-2 text-sm bg-white font-normal">${talukaOpts}</select>
        </label>
      </div>
      <div id="policy-dynamic-fields" class="grid sm:grid-cols-2 gap-3"></div>
      <p id="policy-preview-note" class="text-xs text-indigo-900"></p>
    `;

    document.getElementById('policy-cat-id').onchange = renderDynamicFields;
    document.getElementById('policy-taluka').onchange = renderDynamicFields;

    // Auto-sync Policy Category ID whenever the top Complaint Category changes
    const catMap = {
      'Water Supply & Sanitation': 'C003',
      'Roads & Potholes': 'C001',
      'Electricity': 'C010',
      'Garbage Collection & Waste Management': 'C006',
      'Drainage & Sewage': 'C008',
      'Street Lights': 'C009',
      'Public Health & Hospitals': 'C011',
      'Education & Schools': 'C020',
      'Agriculture & Farmer Issues': 'C022',
      'Public Transport': 'C021',
      'Women & Child Welfare': 'C017',
      'Government Services & Certificates': 'C013'
    };
    const syncPolicyCategory = () => {
      const mapped = catMap[catSelect.value];
      const polCatEl = document.getElementById('policy-cat-id');
      if (mapped && polCatEl && [...polCatEl.options].some((o) => o.value === mapped)) {
        polCatEl.value = mapped;
        renderDynamicFields();
      }
    };
    catSelect.addEventListener('change', syncPolicyCategory);
    syncPolicyCategory();
  
  }

  function renderDynamicFields() {
    if (!activePolicy) return;
    const catEl = document.getElementById('policy-cat-id');
    const fieldsHost = document.getElementById('policy-dynamic-fields');
    const noteEl = document.getElementById('policy-preview-note');
    if (!catEl || !fieldsHost) return;

    const cid = catEl.value;
    const cat = (activePolicy.categories || []).find((c) => c.category_id === cid);
    if (!cat) return;

    const reqIds = String(cat.required_fields || '').split('|').map((s) => s.trim()).filter(Boolean);
    const fMap = new Map((activePolicy.fields || []).map((f) => [f.field_id, f]));
    if (!reqIds.length) {
      fieldsHost.innerHTML = '<p class="text-xs text-slate-600 sm:col-span-2">No additional schema intake questions required for this category under the active policy.</p>';
    } else {
      fieldsHost.innerHTML = reqIds
        .map((fid) => (fMap.has(fid) ? buildFieldInput(fMap.get(fid), 'dyn', undefined) : ''))
        .join('');
    }
    if (noteEl) {
      const flags = [];
      if (cat.sensitive || cat.identity_hiding || !cat.auto_resolution_allowed) flags.push('Human review required');
      if (cat.sensitive || cat.identity_hiding) flags.push('Identity protected');
      if (cat.evidence_mode) flags.push(`Evidence: ${cat.evidence_mode}`);
      if (cat.escalation_hours) flags.push(`Escalation: ${cat.escalation_hours}h`);
      noteEl.textContent = `Master default: ${cat.responsible_department} (${cat.sla_days}d SLA)${flags.length ? ' · ' + flags.join(' · ') : ''}`;
    }
  }

  // Wrap CivicSetuAPI.registerComplaint cleanly to attach live policy metadata & answers
  function hookRegisterComplaint() {
    if (!window.CivicSetuAPI || window.CivicSetuAPI._policyHooked) return;
    const orig = window.CivicSetuAPI.registerComplaint;
    window.CivicSetuAPI.registerComplaint = async function (payload) {
      const catEl = document.getElementById('policy-cat-id');
      const talukaEl = document.getElementById('policy-taluka');
      const fieldsHost = document.getElementById('policy-dynamic-fields');
      const enriched = Object.assign({}, payload);
      if (catEl && catEl.value) {
        enriched.categoryId = catEl.value;
        enriched.taluka = (talukaEl && talukaEl.value) || 'Nanded';
        enriched.answersJson = collectAnswers(fieldsHost);
      }
      return orig.call(this, enriched);
    };
    window.CivicSetuAPI._policyHooked = true;
  }

  // Render live policy status + "Provide Missing Details" follow-up box inside Complaint Tracking
  function renderTrackingPolicyCard() {
    if (typeof S === 'undefined' || !S || !Array.isArray(S.tickets)) return;
    const host = document.getElementById('trk-detail');
    if (!host) return;
    const t = S.tickets.find((x) => x.id === S.trackId) || S.tickets[0];
    if (!t || !t.policyVersion) return;

    let card = document.getElementById('policy-tracking-card');
    if (!card) {
      card = document.createElement('div');
      card.id = 'policy-tracking-card';
      host.prepend(card);
    }

    const missing = Array.isArray(t.missingFields) ? t.missingFields : [];
    const invalid = Array.isArray(t.invalidFields) ? t.invalidFields : [];
    const needIds = [...new Set([...missing, ...invalid.map((x) => x.field_id)])];
    const fMap = new Map(((activePolicy && activePolicy.fields) || []).map((f) => [f.field_id, f]));
    const s = getSession();
    const canAnswer = s && s.role === 'citizen' && t.mine && needIds.length > 0 && !['Verified Fixed', 'Resolved'].includes(t.status);

    card.className = 'mb-4 p-4 rounded-xl border border-indigo-200 bg-indigo-50/60 space-y-2 text-sm';
    card.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-2">
        <b class="text-indigo-950">Active Policy Status (${esc(t.policyVersion)})</b>
        <div class="flex flex-wrap gap-1.5 text-xs">
          ${t.requiresHumanReview ? '<span class="px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 font-bold">Human Review Required</span>' : ''}
          ${t.identityProtected ? '<span class="px-2 py-0.5 rounded-full bg-purple-100 text-purple-900 font-bold">Identity Protected</span>' : ''}
          ${t.humanInterventionRequired ? '<span class="px-2 py-0.5 rounded-full bg-red-600 text-white font-bold">Human Intervention Flagged</span>' : ''}
        </div>
      </div>
      <div class="grid sm:grid-cols-3 gap-2 text-xs text-slate-700">
        <div><b>Category / Taluka:</b> ${esc(t.categoryId || '—')} · ${esc(t.taluka || 'Nanded')}</div>
        <div><b>Due Date:</b> ${t.dueAt ? esc(t.dueAt.slice(0, 10)) : '—'}</div>
        <div><b>Evidence / Escalation:</b> ${esc(t.evidenceMode || 'original')} · ${esc(t.escalationHours || '24|12')}h</div>
      </div>
      ${needIds.length ? `<div class="p-3 rounded-lg bg-amber-50 border border-amber-200 space-y-2">
        <p class="text-xs font-bold text-amber-900">Additional details requested under ${esc(t.policyVersion)} (without restarting your complaint): ${esc(needIds.join(', '))}</p>
        ${canAnswer ? `<div id="followup-fields" class="grid sm:grid-cols-2 gap-2">${needIds.map((fid) => fMap.has(fid) ? buildFieldInput(fMap.get(fid), 'fu', (t.answersJson || {})[fid]) : '').join('')}</div>
        <button id="followup-submit" type="button" class="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold">Save Missing Details</button>
        <span id="followup-msg" class="text-xs ml-2"></span>` : ''}
      </div>` : ''}
    `;

    const btn = document.getElementById('followup-submit');
    if (btn) {
      btn.onclick = async () => {
        btn.disabled = true;
        const msg = document.getElementById('followup-msg');
        try {
          const answers = collectAnswers(document.getElementById('followup-fields'));
          const res = await api(`/complaints/${encodeURIComponent(t.id)}/answers`, {
            method: 'PATCH',
            body: JSON.stringify({ answers })
          });
          if (msg) { msg.className = 'text-xs ml-2 text-emerald-700 font-semibold'; msg.textContent = 'Saved!'; }
          if (window.CivicSetuAPI && typeof window.CivicSetuAPI.hydrateFromBackend === 'function') {
            await window.CivicSetuAPI.hydrateFromBackend();
          }
          if (res && res.ticket) renderTrackingPolicyCard();
        } catch (err) {
          if (msg) { msg.className = 'text-xs ml-2 text-red-700 font-semibold'; msg.textContent = err.message; }
        } finally {
          btn.disabled = false;
        }
      };
    }
  }

  // Hook renderAll so policy card stays in sync when switching tickets or receiving live SSE updates
  function init() {
    hookRegisterComplaint();
    loadActivePolicy();
    if (typeof window.renderAll === 'function' && !window._policyRenderHooked) {
      const origRenderAll = window.renderAll;
      window.renderAll = function () {
        const out = origRenderAll.apply(this, arguments);
        if (!activePolicy) loadActivePolicy();
        else renderTrackingPolicyCard();
        return out;
      };
      window._policyRenderHooked = true;
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(init, 300));
  else setTimeout(init, 300);
})();
