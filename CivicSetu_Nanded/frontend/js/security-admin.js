/**
 * CivicSetu Extension 02 — Security & Prompt-Injection Guard Panel (Commissioner Dashboard)
 * Accessible only to authorized officers / senior administrators; zero PII displayed.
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
    if (!s || !s.token) throw new Error('Sign in as authorized staff first.');
    const headers = Object.assign({ 'Content-Type': 'application/json', Authorization: `Bearer ${s.token}` }, options.headers || {});
    const res = await fetch(`/api${path}`, Object.assign({}, options, { headers }));
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  async function refreshSecurityLogs() {
    const s = session();
    if (!s || !['officer', 'senior'].includes(s.role)) return;
    try {
      const { ok, data } = await api('/security/logs');
      if (!ok || !data.ok) return;
      const logs = data.logs || [];
      $('sec-count').textContent = `${logs.length} event(s) logged`;
      $('sec-rows').innerHTML = logs.map((l) => `
        <tr class="border-b text-xs align-top">
          <td class="p-2 font-mono font-bold">${esc(l.complaint_id || '—')}<div class="text-slate-400 font-normal">${esc(l.source_channel)}</div></td>
          <td class="p-2">${(l.threat_types || []).map((t) => `<span class="inline-block mr-1 mb-1 px-1.5 py-0.5 rounded bg-red-100 text-red-900 font-bold">${esc(t)}</span>`).join('')}</td>
          <td class="p-2">${(l.blocked_actions || []).map((a) => `<div>• ${esc(a)}</div>`).join('')}</td>
          <td class="p-2"><span class="text-emerald-800 font-semibold">${esc(l.processing_outcome)}</span><div class="text-slate-500 mt-0.5">Actor: ${esc(l.actor_masked)}</div></td>
          <td class="p-2">
            <span class="px-2 py-0.5 rounded-full font-bold ${l.review_status === 'reviewed_safe' ? 'bg-emerald-100 text-emerald-800' : l.review_status === 'escalated' ? 'bg-red-100 text-red-800' : 'bg-amber-100 text-amber-900'}">${esc(l.review_status)}</span>
            ${s.role === 'senior' && l.review_status === 'flagged_for_review' ? `<button data-sec-review="${l.id}" class="block mt-1 px-2 py-0.5 rounded border text-xs">Mark Reviewed</button>` : ''}
          </td>
        </tr>
      `).join('') || '<tr><td colspan="5" class="p-3 text-xs text-slate-500">No adversarial inputs or blocked unauthorized actions logged yet.</td></tr>';
    } catch (_e) {}
  }

  function wire() {
    if (!$('security-admin-section')) return;
    $('sec-test-btn').onclick = async () => {
      const text = $('sec-test-input').value.trim();
      if (!text) return;
      const { ok, data } = await api('/security/scan-retrieved', {
        method: 'POST',
        body: JSON.stringify({ complaintId: 'DEMO-RETRIEVED', text })
      });
      const box = $('sec-test-out');
      if (!ok) {
        box.className = 'p-2.5 rounded-lg bg-red-50 border border-red-300 text-red-900 text-xs';
        box.textContent = data.error || 'Scan failed.';
      } else if (data.flagged) {
        box.className = 'p-2.5 rounded-lg bg-amber-50 border border-amber-300 text-amber-950 text-xs space-y-1';
        box.innerHTML = `<div><b>⚠ Suspicious instruction detected &amp; blocked:</b> ${esc((data.threatTypes || []).join(', '))}</div><div><b>Result:</b> ${esc(data.processingOutcome)}</div>`;
      } else {
        box.className = 'p-2.5 rounded-lg bg-emerald-50 border border-emerald-300 text-emerald-900 text-xs';
        box.textContent = 'Clean text — no adversarial instructions detected.';
      }
      box.classList.remove('hidden');
      await refreshSecurityLogs();
    };

    $('sec-rows').onclick = async (e) => {
      const b = e.target.closest('[data-sec-review]');
      if (!b) return;
      await api(`/security/logs/${b.dataset.secReview}`, {
        method: 'PATCH',
        body: JSON.stringify({ review_status: 'reviewed_safe' })
      });
      await refreshSecurityLogs();
    };

    refreshSecurityLogs();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
})();
