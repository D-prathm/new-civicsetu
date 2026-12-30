/**
 * CivicSetu — Accessible, Viewport-Clamped Navigation & Commissioner Dashboard Dropdown
 *
 * UI/UX enhancement only: preserves 100% of existing auth, permissions, routes,
 * and Extensions 01–03. Ensures the dropdown:
 *  - Never shifts off the left or right edge at any viewport (320px to 1920px).
 *  - Displays the Municipal Commissioner Dashboard (senior) / Officer Dashboard (officer)
 *    inside the main account dropdown AND inside the mobile sidebar drawer.
 *  - Works seamlessly with mouse, touch, and keyboard (Escape / Arrow keys / Enter).
 */
(() => {
  function getSession() {
    try { return JSON.parse(sessionStorage.getItem('ct_demo_user') || 'null'); } catch { return null; }
  }

  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  const ROLE_LABEL = {
    citizen: 'Citizen',
    officer: 'Field Officer',
    senior: 'Municipal Commissioner'
  };

  function clampDropdownPosition(trigger, menu) {
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;
    const menuW = Math.min(280, vw - margin * 2);
    menu.style.width = `${menuW}px`;

    // Align menu's right edge with trigger's right edge, clamped strictly within [margin, vw - menuW - margin]
    let left = rect.right - menuW;
    if (left < margin) left = margin;
    if (left + menuW > vw - margin) left = vw - menuW - margin;

    let top = rect.bottom + 8;
    const menuH = menu.offsetHeight || 260;
    if (top + menuH > vh - margin && rect.top - menuH - 8 > margin) {
      top = rect.top - menuH - 8;
    }

    menu.style.position = 'fixed';
    menu.style.left = `${Math.round(left)}px`;
    menu.style.right = 'auto';
    menu.style.top = `${Math.round(top)}px`;
    menu.style.zIndex = '90';
  }

  function buildMainAppDropdown() {
    const header = document.querySelector('div.lg\\:pl-64 > header');
    const profileBtn = document.querySelector('header button[data-go="settings"]');
    if (!header || !profileBtn) return;

    const u = getSession();
    if (!u || !u.role) return;

    // Prevent duplicate mounting
    if (document.getElementById('cs-nav-dd-wrap')) return;

    // Hide cramped inline header buttons injected by enter() — move their exact actions into the clean dropdown & mobile drawer
    const inlineLogout = document.getElementById('btn-logout-hdr');
    const inlineDash = document.getElementById('role-dashboard-link');
    if (inlineLogout) inlineLogout.classList.add('cs-moved-to-dd');
    if (inlineDash) inlineDash.classList.add('cs-moved-to-dd');

    // Also add Commissioner / Officer Dashboard directly inside mobile sidebar drawer (#sidebar)
    const sbNav = document.getElementById('nav');
    if (sbNav && !document.getElementById('cs-sb-dashboard-link') && (u.role === 'senior' || u.role === 'officer')) {
      const sbDash = document.createElement('a');
      sbDash.id = 'cs-sb-dashboard-link';
      sbDash.href = u.role === 'senior' ? '/commissioner-dashboard.html' : '/officer-dashboard.html';
      sbDash.className = 'mx-3 mb-2 py-2.5 px-3 rounded-xl bg-blue-50 hover:bg-blue-100 text-royal font-bold text-sm border border-blue-200 flex items-center justify-center gap-2 transition';
      sbDash.innerHTML = u.role === 'senior'
        ? '<span>🏛️</span><span>Municipal Commissioner Dashboard</span>'
        : '<span>📋</span><span>Officer Dashboard</span>';
      sbNav.after(sbDash);
    }

    // Create clean dropdown trigger right next to profile button (or replace click on a dedicated Menu button)
    const wrap = document.createElement('div');
    wrap.id = 'cs-nav-dd-wrap';
    wrap.className = 'relative shrink-0';

    const trig = document.createElement('button');
    trig.id = 'cs-nav-dd-trigger';
    trig.type = 'button';
    trig.setAttribute('aria-haspopup', 'menu');
    trig.setAttribute('aria-expanded', 'false');
    trig.setAttribute('aria-controls', 'cs-nav-dd-menu');
    trig.className = 'cs-dd-trigger flex items-center gap-2 px-2.5 py-1.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-xs sm:text-sm font-semibold transition';
    trig.innerHTML = `
      <span class="w-8 h-8 rounded-full bg-blue-50 text-royal font-extrabold flex items-center justify-center text-xs shrink-0">${esc((u.name || 'U').slice(0, 2).toUpperCase())}</span>
      <span class="hidden md:flex flex-col text-left leading-tight max-w-[130px]">
        <span class="truncate font-bold text-slate-900">${esc(u.name)}</span>
        <span class="truncate text-[11px] text-slate-500">${esc(ROLE_LABEL[u.role] || u.role)}</span>
      </span>
      <svg class="w-4 h-4 text-slate-500 shrink-0 cs-dd-chevron" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clip-rule="evenodd"/></svg>
    `;

    // Hide original profile button visually (keeping its DOM nodes intact so enter() / scripts never break)
    profileBtn.classList.add('hidden');
    profileBtn.after(wrap);
    wrap.appendChild(trig);

    // Build portal dropdown menu on document.body so no parent overflow/transform can clip it
    const menu = document.createElement('div');
    menu.id = 'cs-nav-dd-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-labelledby', 'cs-nav-dd-trigger');
    menu.className = 'cs-dd-menu hidden';

    const items = [];
    if (u.role === 'senior') {
      items.push(`
        <a href="/commissioner-dashboard.html" role="menuitem" class="cs-dd-item cs-dd-item-primary">
          <span class="cs-dd-icon">🏛️</span>
          <span class="cs-dd-copy">
            <span class="cs-dd-title">Municipal Commissioner Dashboard</span>
            <span class="cs-dd-sub">Analytics, Policies, SLA, Security &amp; Workflows</span>
          </span>
        </a>
      `);
    } else if (u.role === 'officer') {
      items.push(`
        <a href="/officer-dashboard.html" role="menuitem" class="cs-dd-item cs-dd-item-primary">
          <span class="cs-dd-icon">📋</span>
          <span class="cs-dd-copy">
            <span class="cs-dd-title">Officer Dashboard</span>
            <span class="cs-dd-sub">Assigned Worklist, Tasks &amp; Hand-Offs</span>
          </span>
        </a>
      `);
    }

    if (u.role !== 'senior') {
    items.push(`
      <a href="/accountability.html" role="menuitem" class="cs-dd-item">
        <span class="cs-dd-icon">📊</span>
        <span class="cs-dd-copy">
          <span class="cs-dd-title">Public Accountability</span>
          <span class="cs-dd-sub">Citywide transparency &amp; live metrics</span>
        </span>
      </a>
    `);
    }

    items.push(`
      <button type="button" role="menuitem" data-cs-dd-action="settings" class="cs-dd-item">
        <span class="cs-dd-icon">⚙️</span>
        <span class="cs-dd-copy">
          <span class="cs-dd-title">Account &amp; Settings</span>
          <span class="cs-dd-sub">Profile, language &amp; preferences</span>
        </span>
      </button>
    `);

    items.push(`
      <div class="cs-dd-sep" role="separator"></div>
      <button type="button" role="menuitem" data-cs-dd-action="logout" class="cs-dd-item cs-dd-item-danger">
        <span class="cs-dd-icon">🚪</span>
        <span class="cs-dd-copy">
          <span class="cs-dd-title">Log out</span>
          <span class="cs-dd-sub">End current session securely</span>
        </span>
      </button>
    `);

    menu.innerHTML = `
      <div class="cs-dd-head">
        <div class="cs-dd-name">${esc(u.name)}</div>
        <div class="cs-dd-role">${esc(ROLE_LABEL[u.role] || u.role)}${u.staff_id ? ` · ${esc(u.staff_id)}` : ''}</div>
      </div>
      <div class="cs-dd-list">${items.join('')}</div>
    `;
    document.body.appendChild(menu);

    let isOpen = false;
    function setOpen(next) {
      isOpen = Boolean(next);
      menu.classList.toggle('hidden', !isOpen);
      trig.setAttribute('aria-expanded', String(isOpen));
      trig.classList.toggle('cs-dd-open', isOpen);
      if (isOpen) {
        clampDropdownPosition(trig, menu);
      }
    }

    trig.addEventListener('click', (e) => {
      e.stopPropagation();
      setOpen(!isOpen);
    });

    // Keyboard accessibility (Escape, ArrowUp, ArrowDown)
    trig.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
        if (!isOpen && (e.key === 'ArrowDown')) {
          e.preventDefault();
          setOpen(true);
          menu.querySelector('[role="menuitem"]')?.focus();
        }
      } else if (e.key === 'Escape') {
        setOpen(false);
      }
    });

    menu.addEventListener('keydown', (e) => {
      const focusables = [...menu.querySelectorAll('[role="menuitem"]')];
      const idx = focusables.indexOf(document.activeElement);
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        trig.focus();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        focusables[(idx + 1) % focusables.length]?.focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        focusables[(idx - 1 + focusables.length) % focusables.length]?.focus();
      }
    });

    menu.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-cs-dd-action]');
      if (!btn) {
        if (e.target.closest('a[role="menuitem"]')) setOpen(false);
        return;
      }
      const act = btn.getAttribute('data-cs-dd-action');
      setOpen(false);
      if (act === 'settings') {
        profileBtn.click();
      } else if (act === 'logout') {
        if (inlineLogout) inlineLogout.click();
        else if (window.CivicSetuAPI) await window.CivicSetuAPI.logout();
        else { sessionStorage.removeItem('ct_demo_user'); location.reload(); }
      }
    });

    document.addEventListener('click', (e) => {
      if (isOpen && !menu.contains(e.target) && !trig.contains(e.target)) setOpen(false);
    });
    window.addEventListener('resize', () => { if (isOpen) clampDropdownPosition(trig, menu); });
    window.addEventListener('scroll', () => { if (isOpen) clampDropdownPosition(trig, menu); }, true);
  }

  // Observe when user logs in on index.html (enter() appends #btn-logout-hdr)
  function init() {
    buildMainAppDropdown();
    const obs = new MutationObserver(() => {
      if (!document.getElementById('cs-nav-dd-wrap') && document.getElementById('btn-logout-hdr')) {
        buildMainAppDropdown();
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
