/**
 * CivicSetu Extension 03 — Commissioner Dashboard Multi-Department Workflow & Loop Control
 */
(() => {
  const $ = (id) => document.getElementById(id);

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

  function badgeClass(st) {
    const m = {
      COMPLETED: 'bg-emerald-100 text-emerald-800',
      IN_PROGRESS: 'bg-blue-100 text-blue-800',
      ASSIGNED: 'bg-indigo-100 text-indigo-800',
      READY: 'bg-sky-100 text-sky-800',
      BLOCKED: 'bg-slate-200 text-slate-700',
      WAITING_FOR_DEPENDENCY: 'bg-slate-200 text-slate-700',
      PENDING_VERIFICATION: 'bg-amber-100 text-amber-900',
      REJECTED: 'bg-orange-100 text-orange-900',
      ESCALATED: 'bg-red-100 text-red-900'
    };
    return m[st] || 'bg-slate-100 text-slate-700';
  }

  function showMsg(msg, isError = false) {
    const el = $('wf-admin-msg');
    if (!el) return;
    el.textContent = msg;
    el.className = `text-xs font-semibold ${isError ? 'text-red-700' : 'text-emerald-700'}`;
  }

  async function loadConfig() {
    const { ok, data } = await api('/workflows/config');
    if (!ok || !data.config) return;
    if ($('wf-cfg-pair')) $('wf-cfg-pair').value = data.config.max_pair_ping_pong;
    if ($('wf-cfg-total')) $('wf-cfg-total').value = data.config.max_task_handoffs;
    if ($('wf-cfg-same')) $('wf-cfg-same').value = data.config.max_repeated_same_return;
  }

  async function refreshWorkflows() {
    const s = session();
    if (!s || s.role !== 'senior') return;
    try {
      const { ok, data } = await api('/workflows');
      if (!ok || !data.ok) return;
      const sum = data.summary || {};
      const kpiEl = $('wf-admin-kpis');
      if (kpiEl) {
        kpiEl.innerHTML = [
          ['Multi-Dept Workflows', sum.total || 0, 'text-slate-900'],
          ['Active', sum.active || 0, 'text-blue-700'],
          ['Blocked Tasks', sum.blockedTasks || 0, 'text-amber-700'],
          ['Loops / Supervisor Review', `${sum.loopsDetected || 0} / ${sum.supervisorReview || 0}`, (sum.supervisorReview || 0) > 0 ? 'text-red-700' : 'text-emerald-700']
        ].map(([lbl, val, cls]) => `<div class="rounded-lg border p-2.5 bg-slate-50"><div class="text-xs text-slate-500">${esc(lbl)}</div><div class="text-lg font-extrabold ${cls}">${esc(val)}</div></div>`).join('');
      }

      const tbody = $('wf-admin-rows');
      if (!tbody) return;
      const list = data.workflows || [];
      tbody.innerHTML = list.map((w) => {
        const tasksHtml = (w.tasks || []).map((t) => {
          const prereq = (t.unmet_prerequisites || []).length
            ? `<span class="text-[10px] text-slate-500"> (waits: ${t.unmet_prerequisites.map((p) => esc(p.task_code)).join(', ')})</span>`
            : '';
          const actions = [];
          if (t.status === 'PENDING_VERIFICATION') {
            actions.push(`<button data-wf-verify="${t.id}" data-approved="true" class="ml-1 px-1.5 py-0.5 rounded bg-emerald-600 text-white text-[10px]">Verify</button>`);
            actions.push(`<button data-wf-verify="${t.id}" data-approved="false" class="ml-1 px-1.5 py-0.5 rounded bg-red-600 text-white text-[10px]">Reject</button>`);
          }
          if (t.supervisor_review_required || t.status === 'ESCALATED') {
            actions.push(`<button data-wf-override="${t.id}" class="ml-1 px-1.5 py-0.5 rounded bg-indigo-600 text-white text-[10px]">Supervisor Reassign</button>`);
          }
          return `<div class="mb-1 text-xs">
            <span class="font-mono font-bold">[${esc(t.task_code)}]</span>
            <span class="font-semibold">${esc(t.department_name)}</span>: ${esc(t.title)}
            <span class="inline-block ml-1 px-1.5 py-0.5 rounded font-bold text-[10px] ${badgeClass(t.status)}">${esc(t.status)}</span>
            ${t.due_at_ist ? `<span class="text-[10px] text-slate-500 ml-1">Due: ${esc(t.due_at_ist)}</span>` : ''}
            ${prereq}${actions.join('')}
          </div>`;
        }).join('');

        const alertHtml = w.supervisor_review_required
          ? `<div class="mt-1 p-1.5 rounded bg-red-50 border border-red-200 text-[11px] text-red-900 font-semibold">${w.loop_detected ? 'LOOP DETECTED: ' : 'SUPERVISOR REVIEW: '}${esc(w.supervisor_review_reason || 'Intervention needed')}</div>`
          : '';

        return `<tr class="border-b align-top">
          <td class="p-2 text-xs">
            <div class="font-mono font-bold">${esc(w.ticket_id)}</div>
            <div class="text-slate-600">${esc(w.title)}</div>
            <div class="text-[11px] text-slate-400">Ward: ${esc(w.ticket_ward || '—')}</div>
            ${alertHtml}
          </td>
          <td class="p-2 text-xs">
            <div class="font-bold">${w.progress.completed}/${w.progress.total} (${w.progress.percent}%)</div>
            <div class="w-24 h-2 bg-slate-200 rounded overflow-hidden mt-1"><div class="h-full bg-emerald-600" style="width:${w.progress.percent}%"></div></div>
            <div class="mt-1"><span class="px-1.5 py-0.5 rounded text-[10px] font-bold ${badgeClass(w.status)}">${esc(w.status)}</span></div>
          </td>
          <td class="p-2">${tasksHtml}</td>
          <td class="p-2 text-xs">
            <div>${(w.handoffs || []).length} hand-off(s)</div>
            <button data-wf-inspect="${esc(w.ticket_id)}" class="mt-1 px-2 py-1 rounded border text-xs bg-white hover:bg-slate-50">Details</button>
          </td>
        </tr>`;
      }).join('') || '<tr><td colspan="4" class="p-3 text-xs text-slate-500">No multi-department workflows created yet. Use the form above to coordinate departments on an open complaint.</td></tr>';
    } catch (_e) {}
  }

  function bindEvents() {
    const createBtn = $('wf-create-btn');
    if (createBtn) {
      createBtn.addEventListener('click', async () => {
        const ticketId = ($('wf-ticket-id')?.value || '').trim();
        const title = ($('wf-title')?.value || '').trim();
        const t1Dept = ($('wf-t1-dept')?.value || '').trim();
        const t1Title = ($('wf-t1-title')?.value || '').trim();
        const t1Sla = Number($('wf-t1-sla')?.value || 4);
        const t2Dept = ($('wf-t2-dept')?.value || '').trim();
        const t2Title = ($('wf-t2-title')?.value || '').trim();
        const t2Sla = Number($('wf-t2-sla')?.value || 4);
        const t2Mode = $('wf-t2-mode')?.value || 'sequential';
        const t3Dept = ($('wf-t3-dept')?.value || '').trim();
        const t3Title = ($('wf-t3-title')?.value || '').trim();
        const t3Sla = Number($('wf-t3-sla')?.value || 4);

        if (!ticketId || !t1Dept || !t1Title || !t2Dept || !t2Title) {
          return showMsg('Enter a Complaint ID and at least Task 1 and Task 2 details.', true);
        }
        const tasks = [
          { task_code: 'T1', department_id: t1Dept, department_name: t1Dept, title: t1Title, sla_hours: t1Sla },
          { task_code: 'T2', department_id: t2Dept, department_name: t2Dept, title: t2Title, sla_hours: t2Sla }
        ];
        const dependencies = [];
        if (t2Mode === 'sequential') dependencies.push({ prerequisite_task_code: 'T1', dependent_task_code: 'T2' });
        if (t3Dept && t3Title) {
          tasks.push({ task_code: 'T3', department_id: t3Dept, department_name: t3Dept, title: t3Title, sla_hours: t3Sla });
        }

        try {
          const { ok, data } = await api('/workflows', {
            method: 'POST',
            body: JSON.stringify({ ticket_id: ticketId, title: title || `Multi-Department Workflow (${ticketId})`, tasks, dependencies })
          });
          if (!ok) return showMsg(data.error || 'Could not create workflow.', true);
          showMsg(`Workflow created for ${ticketId} (${tasks.length} tasks).`);
          refreshWorkflows();
        } catch (err) {
          showMsg(err.message, true);
        }
      });
    }

    const cfgBtn = $('wf-cfg-save');
    if (cfgBtn) {
      cfgBtn.addEventListener('click', async () => {
        try {
          const { ok, data } = await api('/workflows/config', {
            method: 'PUT',
            body: JSON.stringify({
              max_pair_ping_pong: Number($('wf-cfg-pair')?.value),
              max_task_handoffs: Number($('wf-cfg-total')?.value),
              max_repeated_same_return: Number($('wf-cfg-same')?.value)
            })
          });
          if (!ok) return showMsg(data.error || 'Could not save loop config.', true);
          showMsg('Loop-detection thresholds saved.');
        } catch (err) {
          showMsg(err.message, true);
        }
      });
    }

    document.addEventListener('click', async (ev) => {
      const verBtn = ev.target.closest('[data-wf-verify]');
      if (verBtn) {
        const taskId = verBtn.getAttribute('data-wf-verify');
        const approved = verBtn.getAttribute('data-approved') === 'true';
        const note = window.prompt(approved ? 'Verification note (optional):' : 'Reason for rejection:') || '';
        const { ok, data } = await api(`/tasks/${taskId}/verify`, { method: 'POST', body: JSON.stringify({ approved, note }) });
        showMsg(ok ? (approved ? 'Task verified & downstream tasks checked.' : 'Task verification rejected.') : (data.error || 'Verification failed.'), !ok);
        refreshWorkflows();
        return;
      }
      const ovBtn = ev.target.closest('[data-wf-override]');
      if (ovBtn) {
        const taskId = ovBtn.getAttribute('data-wf-override');
        const dept = window.prompt('Supervisor Override — assign to which department? (e.g. Water Supply, Roads, Sanitation, Electricity & Streetlights)');
        if (!dept) return;
        const reason = window.prompt('Supervisor decision reason (min 5 chars):') || 'Supervisor resolved hand-off dispute';
        const { ok, data } = await api(`/tasks/${taskId}/return`, {
          method: 'POST',
          body: JSON.stringify({ target_department_id: dept, target_department_name: dept, reason, handoff_type: 'TRANSFER' })
        });
        showMsg(ok ? `Supervisor reassigned task to ${dept}.` : (data.error || 'Override failed.'), !ok);
        refreshWorkflows();
        return;
      }
      const inspBtn = ev.target.closest('[data-wf-inspect]');
      if (inspBtn && window.CivicSetuWorkflowDetails) {
        window.CivicSetuWorkflowDetails.open(inspBtn.getAttribute('data-wf-inspect'));
      }
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (!$('workflow-admin-section')) return;
    bindEvents();
    loadConfig();
    refreshWorkflows();
    setInterval(refreshWorkflows, 30000);
  });
})();
