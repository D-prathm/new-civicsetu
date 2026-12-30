/**
 * CivicSetu Extension 03 — Officer Dashboard Department Tasks, Hand-Offs & Return UI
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
    if (!s || !s.token) throw new Error('Sign in as a department officer first.');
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
      PENDING_VERIFICATION: 'bg-amber-100 text-amber-900',
      ESCALATED: 'bg-red-100 text-red-900'
    };
    return m[st] || 'bg-slate-100 text-slate-700';
  }

  function showMsg(msg, isError = false) {
    const el = $('wf-officer-msg');
    if (!el) return;
    el.textContent = msg;
    el.className = `text-xs font-semibold ${isError ? 'text-red-700' : 'text-emerald-700'}`;
  }

  async function loadNotifications() {
    const box = $('wf-officer-notifs');
    if (!box) return;
    try {
      const { ok, data } = await api('/notifications');
      if (!ok || !data.notifications) return;
      const unread = data.notifications.filter((n) => !n.read_at).slice(0, 5);
      box.innerHTML = unread.length
        ? unread.map((n) => `<div class="p-2 rounded bg-blue-50 border border-blue-200 text-xs text-blue-950">${esc(n.message)}</div>`).join('')
        : '<div class="text-xs text-slate-500">No new hand-off or dependency notifications.</div>';
    } catch (_e) {}
  }

  async function loadTasks() {
    const s = session();
    if (!s || !['officer', 'senior'].includes(s.role)) return;
    const tbody = $('wf-officer-rows');
    if (!tbody) return;
    try {
      const { ok, data } = await api('/tasks/my-department');
      if (!ok || !data.ok) return;
      const tasks = data.tasks || [];
      tbody.innerHTML = tasks.map((t) => {
        const prereqHtml = (t.prerequisites || []).length
          ? t.prerequisites.map((p) => `<div class="text-[11px] ${p.status === 'COMPLETED' ? 'text-emerald-700' : 'text-amber-800 font-semibold'}">[${esc(p.task_code)}] ${esc(p.department_name)}: ${esc(p.status)}</div>`).join('')
          : '<span class="text-[11px] text-slate-400">Independent / Parallel</span>';

        const isBlocked = t.status === 'BLOCKED' || t.status === 'WAITING_FOR_DEPENDENCY';
        const isDone = t.status === 'COMPLETED' || t.status === 'PENDING_VERIFICATION';
        const isEsc = t.status === 'ESCALATED';

        const btns = [];
        if (!isBlocked && !isDone && !isEsc) {
          if (t.status === 'READY' || t.status === 'ASSIGNED') {
            btns.push(`<button data-task-accept="${t.id}" class="px-2 py-1 rounded border text-xs bg-white">Accept</button>`);
            btns.push(`<button data-task-start="${t.id}" class="px-2 py-1 rounded bg-blue-600 text-white text-xs">Start</button>`);
          }
          if (t.status === 'IN_PROGRESS' || t.status === 'ASSIGNED' || t.status === 'READY') {
            btns.push(`<button data-task-complete="${t.id}" class="px-2 py-1 rounded bg-emerald-600 text-white text-xs">Complete</button>`);
          }
          btns.push(`<button data-task-return="${t.id}" class="px-2 py-1 rounded bg-amber-600 text-white text-xs">Return / Hand-off</button>`);
        }
        btns.push(`<button data-wf-inspect="${esc(t.ticket_id)}" class="px-2 py-1 rounded border text-xs">Workflow</button>`);

        return `<tr class="border-b align-top text-xs">
          <td class="p-2">
            <div class="font-mono font-bold">${esc(t.ticket_id)} · [${esc(t.task_code)}]</div>
            <div class="font-semibold text-slate-800">${esc(t.title)}</div>
            <div class="text-slate-500">Ward: ${esc(t.ticket_ward || '—')}</div>
          </td>
          <td class="p-2">${esc(t.department_name)}<div class="text-[11px] text-slate-500">${esc(t.assigned_officer_name || 'Unassigned')}</div></td>
          <td class="p-2">${prereqHtml}</td>
          <td class="p-2">
            <span class="px-2 py-0.5 rounded font-bold text-[11px] ${badgeClass(t.status)}">${esc(t.status)}</span>
            ${t.supervisor_review_required ? `<div class="text-[11px] text-red-700 font-bold mt-1">Supervisor Review Flagged</div>` : ''}
          </td>
          <td class="p-2">
            ${t.due_at_ist ? `<div class="font-semibold">${esc(t.due_at_ist)}</div>` : '<div class="text-slate-400">Starts when unlocked</div>'}
            <div class="text-[11px] text-slate-500">${t.sla_hours} working hrs</div>
          </td>
          <td class="p-2"><div class="flex flex-wrap gap-1">${btns.join('')}</div></td>
        </tr>`;
      }).join('') || '<tr><td colspan="6" class="p-3 text-xs text-slate-500">No multi-department tasks assigned to your department yet.</td></tr>';
    } catch (_e) {}
  }

  function bindEvents() {
    document.addEventListener('click', async (ev) => {
      const acc = ev.target.closest('[data-task-accept]');
      if (acc) {
        const id = acc.getAttribute('data-task-accept');
        const { ok, data } = await api(`/tasks/${id}/accept`, { method: 'POST', body: '{}' });
        showMsg(ok ? 'Task accepted.' : (data.error || 'Could not accept task.'), !ok);
        loadTasks();
        return;
      }
      const st = ev.target.closest('[data-task-start]');
      if (st) {
        const id = st.getAttribute('data-task-start');
        const { ok, data } = await api(`/tasks/${id}/progress`, { method: 'POST', body: JSON.stringify({ status: 'IN_PROGRESS', note: 'Started field work' }) });
        showMsg(ok ? 'Task started (IN_PROGRESS).' : (data.error || 'Could not start task.'), !ok);
        loadTasks();
        return;
      }
      const comp = ev.target.closest('[data-task-complete]');
      if (comp) {
        const id = comp.getAttribute('data-task-complete');
        const note = window.prompt('Enter completion summary / work done:') || 'Department task completed';
        const { ok, data } = await api(`/tasks/${id}/complete`, { method: 'POST', body: JSON.stringify({ note }) });
        showMsg(ok ? (data.pendingVerification ? 'Submitted for supervisor verification.' : `Task completed!${data.unlockedTasks?.length ? ` Unlocked ${data.unlockedTasks.length} downstream task(s).` : ''}`) : (data.error || 'Could not complete task.'), !ok);
        loadTasks();
        loadNotifications();
        return;
      }
      const ret = ev.target.closest('[data-task-return]');
      if (ret) {
        const id = ret.getAttribute('data-task-return');
        const dept = window.prompt('Target Department (e.g. Water Supply, Drainage, Roads, Sanitation, Electricity & Streetlights):');
        if (!dept) return;
        const reason = window.prompt('Mandatory reason for returning / transferring this task (min 5 chars):');
        if (!reason || reason.trim().length < 5) return showMsg('Return cancelled: a reason (min 5 characters) is mandatory.', true);
        const { ok, data } = await api(`/tasks/${id}/return`, {
          method: 'POST',
          body: JSON.stringify({ target_department_id: dept.trim(), target_department_name: dept.trim(), reason: reason.trim(), handoff_type: 'RETURN' })
        });
        if (!ok) showMsg(data.error || 'Could not return task.', true);
        else if (data.loopDetected) showMsg(`LOOP DETECTED: ${data.message}`, true);
        else showMsg(`Task returned to ${dept.trim()} and logged.`);
        loadTasks();
        loadNotifications();
        return;
      }
      const insp = ev.target.closest('[data-wf-inspect]');
      if (insp && window.CivicSetuWorkflowDetails) {
        window.CivicSetuWorkflowDetails.open(insp.getAttribute('data-wf-inspect'));
      }
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (!$('workflow-officer-section')) return;
    bindEvents();
    loadTasks();
    loadNotifications();
    setInterval(() => { loadTasks(); loadNotifications(); }, 30000);
  });
})();
