/**
 * CivicSetu Extension 03 — Complaint Workflow Details Modal (Parent Complaint + Tasks + Hand-Off History)
 * Shared across index.html, officer-dashboard.html, and commissioner-dashboard.html.
 */
(() => {
  function session() {
    try { return JSON.parse(sessionStorage.getItem('ct_demo_user') || 'null'); } catch { return null; }
  }

  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function ensureModal() {
    let el = document.getElementById('cs-wf-modal');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'cs-wf-modal';
    el.className = 'fixed inset-0 z-50 hidden bg-slate-900/60 flex items-center justify-center p-4';
    el.innerHTML = `
      <div class="bg-white rounded-2xl shadow-xl max-w-2xl w-full max-h-[85vh] overflow-y-auto p-5 space-y-4">
        <div class="flex items-center justify-between border-b pb-2">
          <div>
            <h3 id="cs-wf-modal-title" class="font-bold text-lg text-slate-900">Complaint Workflow</h3>
            <p id="cs-wf-modal-sub" class="text-xs text-slate-500"></p>
          </div>
          <button id="cs-wf-modal-close" class="px-2.5 py-1 rounded-lg border text-sm">Close</button>
        </div>
        <div id="cs-wf-modal-body" class="space-y-3 text-sm"></div>
      </div>`;
    document.body.appendChild(el);
    el.querySelector('#cs-wf-modal-close').onclick = () => el.classList.add('hidden');
    el.addEventListener('click', (e) => { if (e.target === el) el.classList.add('hidden'); });
    return el;
  }

  async function open(ticketId) {
    const s = session();
    const modal = ensureModal();
    const body = modal.querySelector('#cs-wf-modal-body');
    modal.querySelector('#cs-wf-modal-title').textContent = `Multi-Department Workflow · ${ticketId}`;
    modal.querySelector('#cs-wf-modal-sub').textContent = 'One parent complaint with linked department tasks and hand-off audit trail';
    body.innerHTML = '<div class="text-xs text-slate-500">Loading workflow details…</div>';
    modal.classList.remove('hidden');

    if (!s || !s.token) {
      body.innerHTML = '<div class="text-xs text-red-700">Please sign in to view complaint workflow details.</div>';
      return;
    }
    try {
      const res = await fetch(`/api/workflows/ticket/${encodeURIComponent(ticketId)}`, {
        headers: { Authorization: `Bearer ${s.token}` }
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        body.innerHTML = `<div class="text-xs text-red-700">${esc(data.error || 'Could not load workflow.')}</div>`;
        return;
      }
      if (!data.hasWorkflow || !data.workflow) {
        body.innerHTML = '<div class="text-xs text-slate-600">This is a standard single-department complaint (no multi-department workflow attached).</div>';
        return;
      }
      const w = data.workflow;
      const tasksHtml = (w.tasks || []).map((t) => `
        <div class="p-3 rounded-xl border bg-slate-50 flex flex-wrap justify-between gap-2">
          <div>
            <div class="font-bold text-slate-900"><span class="font-mono">[${esc(t.task_code)}]</span> ${esc(t.title)}</div>
            <div class="text-xs text-slate-600">Department: <strong>${esc(t.department_name)}</strong>${t.assigned_officer_name ? ` · Officer: ${esc(t.assigned_officer_name)}` : ''}</div>
            ${(t.unmet_prerequisites || []).length ? `<div class="text-xs text-amber-800 mt-0.5">Waiting for: ${t.unmet_prerequisites.map((p) => `[${esc(p.task_code)}] ${esc(p.department_name)}`).join(', ')}</div>` : ''}
          </div>
          <div class="text-right text-xs">
            <span class="px-2 py-0.5 rounded font-bold bg-white border">${esc(t.status)}</span>
            ${t.due_at_ist ? `<div class="text-slate-500 mt-1">Due: ${esc(t.due_at_ist)}</div>` : ''}
          </div>
        </div>`).join('');

      const hoHtml = (w.handoffs || []).map((h) => `
        <li class="text-xs border-l-2 ${h.is_loop_flagged ? 'border-red-500 bg-red-50 p-1.5 rounded' : 'border-blue-400 pl-2'}">
          <strong>${esc(h.handoff_type)}</strong>: ${esc(h.from_department_name || 'Coordinator')} → ${esc(h.to_department_name)}
          ${h.reason ? `<div class="text-slate-600">${esc(h.reason)}</div>` : ''}
        </li>`).join('') || '<li class="text-xs text-slate-500">No hand-offs recorded yet.</li>';

      body.innerHTML = `
        <div class="flex items-center justify-between bg-slate-100 rounded-xl p-3">
          <div><div class="text-xs text-slate-500">Overall Status</div><div class="font-bold">${esc(w.status)} (${w.progress.completed}/${w.progress.total} tasks · ${w.progress.percent}%)</div></div>
          <div class="w-32 h-2.5 bg-slate-300 rounded overflow-hidden"><div class="h-full bg-emerald-600" style="width:${w.progress.percent}%"></div></div>
        </div>
        ${w.supervisor_review_required ? `<div class="p-2.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-900 font-semibold">Supervisor Review Required: ${esc(w.supervisor_review_reason || 'Loop or escalation flagged')}</div>` : ''}
        <div><h4 class="font-bold text-xs uppercase text-slate-500 mb-2">Participating Departments & Tasks</h4><div class="space-y-2">${tasksHtml}</div></div>
        <div><h4 class="font-bold text-xs uppercase text-slate-500 mb-2">Department Hand-Off History</h4><ul class="space-y-1.5">${hoHtml}</ul></div>`;
    } catch (err) {
      body.innerHTML = `<div class="text-xs text-red-700">${esc(err.message)}</div>`;
    }
  }

  window.CivicSetuWorkflowDetails = { open };
})();
