/**
 * CivicSetu — Office Hours & Official Holiday Calendar Manager (Commissioner Dashboard)
 * Enforces senior role via backend auth('senior') + adminGateway.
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

  function setMsg(text, tone = 'emerald') {
    const el = $('hol-msg');
    if (!el) return;
    el.className = tone === 'red'
      ? 'p-2.5 rounded-lg bg-red-50 border border-red-300 text-red-900 text-xs font-semibold'
      : 'p-2.5 rounded-lg bg-emerald-50 border border-emerald-300 text-emerald-900 text-xs font-semibold';
    el.textContent = text;
    el.classList.remove('hidden');
  }

  async function refreshHolidays() {
    const s = session();
    if (!s || s.role !== 'senior') return;
    try {
      const { ok, data } = await api('/holidays');
      if (!ok || !data.ok) return;

      const st = data.officeStatus || {};
      $('hol-office-pill').innerHTML = st.open
        ? '<span class="px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-100 text-emerald-900">● Office Open Now (IST)</span>'
        : '<span class="px-2.5 py-1 rounded-full text-xs font-bold bg-amber-100 text-amber-900">● Office Closed (SLA Paused)</span>';
      $('hol-office-detail').textContent = st.open
        ? `${st.reason} · Closes ${st.closesAtIst || '6:15 PM IST'}`
        : `${st.reason || 'Outside working hours'} · Next opening: ${st.nextOpeningAtIst || 'Next working day 9:45 AM IST'}`;
      $('hol-cal-status').textContent = data.calendarStatus || '';

      const upcoming = data.upcomingHolidays || [];
      $('hol-upcoming').innerHTML = upcoming.length
        ? upcoming.map((h) => `<span class="px-2.5 py-1 rounded-lg text-xs border ${h.holiday_type === 'special_working_day' ? 'bg-blue-50 border-blue-200 text-blue-900' : 'bg-amber-50 border-amber-200 text-amber-900'}"><b>${esc(String(h.holiday_date).slice(0, 10))}</b> · ${esc(h.holiday_name)} (${esc(h.holiday_type)})</span>`).join('')
        : '<span class="text-xs text-slate-500">No upcoming holidays entered yet. Add verified Maharashtra / Nanded official holidays below.</span>';

      $('hol-rows').innerHTML = (data.holidays || []).map((h) => `
        <tr class="border-b text-xs ${h.is_active ? '' : 'opacity-50'}">
          <td class="p-2 font-mono font-semibold">${esc(String(h.holiday_date).slice(0, 10))}</td>
          <td class="p-2 font-semibold">${esc(h.holiday_name)}</td>
          <td class="p-2">${esc(h.holiday_type)}</td>
          <td class="p-2">${esc(h.scope)}</td>
          <td class="p-2">${h.is_active ? '<span class="text-emerald-700 font-bold">Active</span>' : 'Inactive'}</td>
          <td class="p-2"><button data-hol-toggle="${h.id}" data-hol-active="${h.is_active ? '1' : '0'}" class="px-2 py-1 rounded border text-xs">${h.is_active ? 'Deactivate' : 'Reactivate'}</button></td>
        </tr>
      `).join('') || '<tr><td colspan="6" class="p-3 text-xs text-slate-500">No holidays stored yet.</td></tr>';
    } catch (err) {
      setMsg(err.message, 'red');
    }
  }

  function wire() {
    if (!$('holiday-admin-section')) return;
    $('hol-form').onsubmit = async (e) => {
      e.preventDefault();
      const body = {
        holiday_date: $('hol-date').value,
        holiday_name: $('hol-name').value.trim(),
        holiday_type: $('hol-type').value,
        scope: $('hol-scope').value,
        source_reference: $('hol-source').value.trim() || 'Admin-verified official gazette'
      };
      const { ok, data } = await api('/holidays', { method: 'POST', body: JSON.stringify(body) });
      if (!ok) return setMsg(data.error || 'Could not add holiday.', 'red');
      $('hol-form').reset();
      setMsg(`Saved ${body.holiday_date} (${body.holiday_name}) and logged in holiday history.`, 'emerald');
      await refreshHolidays();
    };

    $('hol-rows').onclick = async (e) => {
      const b = e.target.closest('[data-hol-toggle]');
      if (!b) return;
      const nextActive = b.dataset.holActive !== '1';
      const { ok, data } = await api(`/holidays/${b.dataset.holToggle}`, {
        method: 'PATCH',
        body: JSON.stringify({ is_active: nextActive })
      });
      if (!ok) return setMsg(data.error || 'Could not update holiday.', 'red');
      setMsg(`Holiday #${b.dataset.holToggle} ${nextActive ? 'reactivated' : 'deactivated'} (history preserved).`, 'emerald');
      await refreshHolidays();
    };

    $('hol-migrate-btn').onclick = async () => {
      const { ok, data } = await api('/sla/migrate-open', { method: 'POST', body: '{}' });
      if (!ok) return setMsg(data.error || 'Migration failed.', 'red');
      setMsg(`Recalculated ${data.migratedCount} open legacy complaint(s) to official business-hours SLA (previous deadlines preserved in history).`, 'emerald');
      if (typeof window.load === 'function') await window.load();
    };

    refreshHolidays();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
})();
