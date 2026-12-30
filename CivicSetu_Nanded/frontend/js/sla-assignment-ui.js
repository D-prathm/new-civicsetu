/* CivicSetu — Stage 1 (Dynamic SLA) & Stage 2 (Automatic Department Assignment) Shared UI Kit */
(function () {
  const NANDED_TALUKAS = [
    'Nanded', 'Ardhapur', 'Mudkhed', 'Bhokar', 'Umri', 'Loha', 'Kandhar',
    'Kinwat', 'Himayatnagar', 'Hadgaon', 'Mahur', 'Degloor', 'Mukhed',
    'Dharmabad', 'Biloli', 'Naigaon'
  ];

  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function getSession() {
    try { return JSON.parse(sessionStorage.getItem('ct_demo_user') || 'null'); } catch { return null; }
  }

  function getDeptIcon(deptName) {
    const s = String(deptName || '').toLowerCase();
    if (/water|pipe|drinking|jal/.test(s)) return '💧';
    if (/road|pothole|public works|pwd|infra/.test(s)) return '🛣️';
    if (/electric|power|street\s*light|msedcl/.test(s)) return '⚡';
    if (/sanit|garbage|waste|swachh|clean/.test(s)) return '♻️';
    if (/drain|sew|flood/.test(s)) return '🌊';
    if (/health|hospital|medical/.test(s)) return '🏥';
    if (/educat|school/.test(s)) return '🎓';
    if (/agri|farm/.test(s)) return '🌾';
    if (/police|safety|fire/.test(s)) return '🛡️';
    if (/transport|bus/.test(s)) return '🚌';
    if (/revenue|certif|gov/.test(s)) return '🏛️';
    return '🏢';
  }

  function policySourceLabel(src) {
    if (src === 'local_rule') return 'Local Rule';
    if (src === 'category_default') return 'Category Policy';
    if (src === 'manual_reassignment') return 'Reassigned';
    return '';
  }

  function computeSla(t) {
    if (!t) return { code: 'on_track', label: 'On Track', progressPct: 0, remainingHours: null };
    const isDone = ['Verified Fixed', 'Resolved'].includes(t.status);
    if (isDone) {
      return { code: 'resolved', label: 'Resolved', progressPct: 100, remainingHours: 0 };
    }
    const nowMs = Date.now();
    const subMs = t.createdAtIso
      ? new Date(t.createdAtIso).getTime()
      : (t.createdAt ? Number(t.createdAt) * 1000 : nowMs);
    const dueMs = t.dueAt
      ? new Date(t.dueAt).getTime()
      : (t.dueAtEpoch ? Number(t.dueAtEpoch) * 1000 : (subMs + (t.slaTotalSec || 86400) * 1000));

    if (t.slaStatusCode && t.slaStatus) {
      const remH = typeof t.remainingBusinessSec === 'number'
        ? +(t.remainingBusinessSec / 3600).toFixed(1)
        : +((dueMs - nowMs) / 3600000).toFixed(1);
      return {
        code: t.slaStatusCode,
        label: t.slaStatus,
        progressPct: typeof t.slaProgressPct === 'number' ? t.slaProgressPct : 0,
        remainingHours: remH
      };
    }

    if (nowMs > dueMs) {
      return {
        code: 'overdue',
        label: 'Overdue',
        progressPct: 100,
        remainingHours: +((dueMs - nowMs) / 3600000).toFixed(1)
      };
    }
    const totalMs = Math.max(1, dueMs - subMs);
    const elapsedMs = Math.max(0, nowMs - subMs);
    const remMs = Math.max(0, dueMs - nowMs);
    const progressPct = Math.min(99, Math.max(0, Math.round((elapsedMs / totalMs) * 100)));
    const remHours = +(remMs / 3600000).toFixed(1);
    const dueSoon = (remMs / totalMs) <= 0.25 || remHours <= 6;
    return {
      code: dueSoon ? 'due_soon' : 'on_track',
      label: dueSoon ? 'Due Soon' : 'On Track',
      progressPct,
      remainingHours: remHours
    };
  }

  function renderSlaBadge(t) {
    const s = computeSla(t);
    const styles = {
      on_track: 'background:#ECFDF5;color:#047857;border:1px solid #A7F3D0;',
      due_soon: 'background:#FFFBEB;color:#B45309;border:1px solid #FDE68A;',
      overdue: 'background:#FEF2F2;color:#B91C1C;border:1px solid #FECACA;',
      resolved: 'background:#F0FDF4;color:#166534;border:1px solid #BBF7D0;'
    };
    const dots = { on_track: '#10B981', due_soon: '#F59E0B', overdue: '#DC2626', resolved: '#16A34A' };
    return `<span class="cs-sla-pill" style="display:inline-flex;align-items:center;gap:5px;padding:2px 9px;border-radius:9999px;font-size:11.5px;font-weight:700;white-space:nowrap;${styles[s.code] || styles.on_track}"><span style="width:6px;height:6px;border-radius:9999px;background:${dots[s.code] || '#10B981'}"></span>${esc(s.label)}</span>`;
  }

  function renderDepartmentBadge(deptName, policySource) {
    const icon = getDeptIcon(deptName);
    const src = policySourceLabel(policySource);
    return `<span class="cs-dept-badge" style="display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:8px;background:#F1F5F9;border:1px solid #E2E8F0;color:#1E293B;font-size:12px;font-weight:600;line-height:1.25;"><span>${icon}</span><span>${esc(deptName || 'Unassigned')}</span>${src ? `<span style="font-size:10px;font-weight:700;padding:1px 6px;border-radius:999px;background:#EFF6FF;color:#1D4ED8;border:1px solid #BFDBFE;">${esc(src)}</span>` : ''}</span>`;
  }

  function formatDateShort(tsOrIso) {
    if (!tsOrIso) return '—';
    const d = typeof tsOrIso === 'number' ? new Date(tsOrIso * 1000) : new Date(tsOrIso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
  }

  function formatDateTimeIst(tsOrIso) {
    if (!tsOrIso) return '—';
    const d = typeof tsOrIso === 'number' ? new Date(tsOrIso * 1000) : new Date(tsOrIso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
  }

  function formatRemainingLabel(t) {
    const s = computeSla(t);
    if (s.code === 'resolved') return 'Completed';
    if (s.remainingHours === null || !Number.isFinite(s.remainingHours)) return '—';
    if (s.code === 'overdue') {
      const h = Math.abs(s.remainingHours);
      return h >= 24 ? `Overdue by ${(h / 24).toFixed(1)}d` : `Overdue by ${h.toFixed(1)}h`;
    }
    const h = Math.max(0, s.remainingHours);
    return h >= 24 ? `${(h / 24).toFixed(1)} days left` : `${h.toFixed(1)} hrs left`;
  }

  function renderCitizenSlaCard(t) {
    const s = computeSla(t);
    const barColor = s.code === 'resolved' ? '#10B981' : (s.code === 'overdue' ? '#DC2626' : (s.code === 'due_soon' ? '#F59E0B' : '#2563EB'));
    const subStr = formatDateShort(t.createdAtIso || t.createdAt);
    const dueStr = t.dueAtIst || formatDateShort(t.dueAt || t.dueAtEpoch || (t.createdAt + (t.slaTotalSec || 86400)));
    const remStr = formatRemainingLabel(t);
    return `
      <div class="rounded-xl bg-slate-50 border border-slate-200 p-4 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div class="text-xs font-bold uppercase tracking-wide text-slate-500">Resolution Timeline</div>
            <div class="mt-1">${renderDepartmentBadge(t.department, t.assignmentPolicySource)}</div>
          </div>
          <div class="text-right">
            ${renderSlaBadge(t)}
            <div class="text-xs text-slate-500 mt-1 font-medium">${esc(remStr)}</div>
          </div>
        </div>
        <div class="grid grid-cols-2 gap-3 text-sm pt-1">
          <div class="bg-white rounded-lg border border-slate-200 px-3 py-2">
            <div class="text-[11px] font-semibold uppercase text-slate-500">Submitted</div>
            <div class="font-bold text-slate-900 mt-0.5">${esc(subStr)}</div>
          </div>
          <div class="bg-white rounded-lg border border-slate-200 px-3 py-2">
            <div class="text-[11px] font-semibold uppercase text-slate-500">Expected Deadline</div>
            <div class="font-bold text-slate-900 mt-0.5">${esc(s.code === 'resolved' ? 'Resolved' : dueStr)}</div>
          </div>
        </div>
        <div>
          <div class="h-2.5 bg-slate-200 rounded-full overflow-hidden" role="progressbar" aria-valuenow="${s.progressPct}" aria-valuemin="0" aria-valuemax="100" aria-label="Resolution timeline progress">
            <div style="width:${s.progressPct}%;height:100%;background:${barColor};transition:width 0.3s ease;"></div>
          </div>
          <div class="flex justify-between text-xs text-slate-500 mt-1">
            <span>${s.code === 'resolved' ? 'Complaint resolved' : (s.code === 'overdue' ? 'Past expected deadline — escalated for priority action' : `${s.progressPct}% of expected resolution window elapsed`)}</span>
            ${t.taluka ? `<span class="font-semibold text-slate-700">${esc(t.taluka)} Taluka</span>` : ''}
          </div>
        </div>
      </div>`;
  }

  function ensureModalEl() {
    let modal = document.getElementById('cs-assign-hist-modal');
    if (modal) return modal;
    modal = document.createElement('div');
    modal.id = 'cs-assign-hist-modal';
    modal.className = 'fixed inset-0 z-[1300] bg-slate-900/50 hidden items-center justify-center p-4';
    modal.innerHTML = `
      <div class="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden">
        <div class="flex items-center justify-between gap-3 px-5 py-4 border-b border-slate-200">
          <div>
            <h3 class="font-bold text-base text-slate-900">Department Assignment History</h3>
            <p id="cs-ah-sub" class="text-xs text-slate-500 mt-0.5"></p>
          </div>
          <button id="cs-ah-close" type="button" class="px-2.5 py-1.5 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-100 text-sm font-bold">✕</button>
        </div>
        <div id="cs-ah-body" class="p-5 overflow-y-auto space-y-4 text-sm"></div>
      </div>`;
    document.body.appendChild(modal);
    modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
    document.getElementById('cs-ah-close').onclick = closeModal;
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.classList.contains('hidden')) closeModal(); });
    return modal;
  }

  function closeModal() {
    const m = document.getElementById('cs-assign-hist-modal');
    if (m) { m.classList.add('hidden'); m.classList.remove('flex'); }
  }

  async function openAssignmentHistoryModal(ticketId, onReassigned) {
    const s = getSession();
    if (!s || !s.token) return;
    const modal = ensureModalEl();
    const sub = document.getElementById('cs-ah-sub');
    const body = document.getElementById('cs-ah-body');
    sub.textContent = `Complaint ${ticketId}`;
    body.innerHTML = '<p class="text-slate-500">Loading assignment history…</p>';
    modal.classList.remove('hidden');
    modal.classList.add('flex');

    try {
      const r = await fetch(`/api/complaints/${encodeURIComponent(ticketId)}/assignment-history`, {
        headers: { Authorization: 'Bearer ' + s.token }
      });
      const d = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || 'Unable to load assignment history.');

      const c = d.complaint || {};
      const rows = d.history || [];
      let html = `
        <div class="rounded-xl bg-slate-50 border border-slate-200 p-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div class="text-xs text-slate-500">Current Assigned Department</div>
            <div class="mt-1">${renderDepartmentBadge(c.department, c.assignment_policy_source)}</div>
          </div>
          <div class="text-xs text-slate-600 text-right">
            <div><b>Taluka:</b> ${esc(c.taluka || 'Nanded')}</div>
            <div><b>SLA Source:</b> ${esc(policySourceLabel(c.sla_policy_source) || 'Standard Policy')}</div>
          </div>
        </div>`;

      if (rows.length) {
        html += `<div class="space-y-2.5">
          ${rows.map((h) => `
            <div class="rounded-xl border border-slate-200 p-3 bg-white">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="font-semibold text-slate-900">
                  ${h.previous_department ? `<span class="text-slate-500">${esc(h.previous_department)}</span> <span class="mx-1 text-slate-400">→</span> ` : '<span class="text-xs uppercase font-bold text-blue-700 mr-1.5">Initial</span>'}
                  <span>${esc(h.new_department)}</span>
                </div>
                <span class="text-xs text-slate-500">${esc(formatDateTimeIst(h.changed_at))}</span>
              </div>
              <p class="text-xs text-slate-600 mt-1">${esc(h.reason)}</p>
              <div class="text-[11px] text-slate-500 mt-1.5 flex flex-wrap gap-3">
                <span><b>Authorized by:</b> ${esc(h.changed_by_name || 'Policy Engine')} (${esc(h.changed_by_role || 'system')})</span>
                ${h.policy_source ? `<span><b>Source:</b> ${esc(policySourceLabel(h.policy_source) || h.policy_source)}</span>` : ''}
              </div>
            </div>`).join('')}
        </div>`;
      } else {
        html += `<p class="text-xs text-slate-500">No reassignment records logged yet for this complaint. Current department was set on initial registration.</p>`;
      }

      if (s.role === 'senior') {
        const depts = [
          'Water Supply', 'Roads & Infrastructure', 'Electricity & Streetlights', 'Sanitation & Waste',
          'Public Works Department', 'Water Supply Department', 'Health & Sanitation Department',
          'Electrical & Streetlight Department', 'Drainage & Sewage', 'Revenue & Administration'
        ];
        html += `
          <form id="cs-ah-reassign-form" class="pt-3 border-t border-slate-200 space-y-2.5">
            <div class="text-xs font-bold uppercase text-slate-600">Reassign Department (SLA deadline is preserved)</div>
            <div class="grid sm:grid-cols-2 gap-2">
              <select id="cs-ah-dept" class="border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white" required>
                ${depts.map((dn) => `<option value="${esc(dn)}" ${dn === c.department ? 'selected' : ''}>${esc(dn)}</option>`).join('')}
              </select>
              <input id="cs-ah-reason" required placeholder="Reason for reassignment" class="border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white">
            </div>
            <div id="cs-ah-err" class="text-xs text-red-600 font-semibold"></div>
            <button type="submit" class="px-4 py-2 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-xs font-bold">Save Reassignment</button>
          </form>`;
      }

      body.innerHTML = html;

      const form = document.getElementById('cs-ah-reassign-form');
      if (form) {
        form.onsubmit = async (ev) => {
          ev.preventDefault();
          const errEl = document.getElementById('cs-ah-err');
          errEl.textContent = '';
          const newDept = document.getElementById('cs-ah-dept').value;
          const reason = document.getElementById('cs-ah-reason').value.trim();
          if (!reason) { errEl.textContent = 'Please provide a reason for reassignment.'; return; }
          try {
            const resp = await fetch(`/api/complaints/${encodeURIComponent(ticketId)}/action`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.token },
              body: JSON.stringify({ action: 'assign', department: newDept, note: reason })
            });
            const resData = await resp.json();
            if (!resp.ok || !resData.ok) throw new Error(resData.error || 'Reassignment failed.');
            if (typeof onReassigned === 'function') await onReassigned();
            await openAssignmentHistoryModal(ticketId, onReassigned);
          } catch (err) {
            errEl.textContent = err.message;
          }
        };
      }
    } catch (err) {
      body.innerHTML = `<p class="text-red-700 text-sm">${esc(err.message)}</p>`;
    }
  }

  window.CivicSetuSlaUI = {
    NANDED_TALUKAS,
    computeSla,
    renderSlaBadge,
    renderDepartmentBadge,
    renderCitizenSlaCard,
    formatDateShort,
    formatDateTimeIst,
    formatRemainingLabel,
    openAssignmentHistoryModal
  };
})();
