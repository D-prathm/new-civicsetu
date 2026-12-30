// Command palette, tour, advanced options, autosave, form steps, filters, deep links,
// tooltips, bulk actions, country formats, devices and live updates.
(() => {
  const $ = id => document.getElementById(id);
  const make = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
  const store = { get: k => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }, del: k => { try { localStorage.removeItem(k); } catch {} } };
  const session = () => { try { return JSON.parse(sessionStorage.getItem('ct_demo_user')); } catch { return null; } };
  const api = async (path, options = {}) => {
    const r = await fetch('/api' + path, { ...options, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + session()?.token } });
    const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Request failed'); return d;
  };
  const firstHash = location.hash;
  const BTN = 'px-3 py-2 rounded-lg border border-line bg-white text-sm font-semibold';

  document.head.append(make('style', { textContent: `
  #hdr-ward{max-width:13rem;text-overflow:ellipsis}
  .pro-back{position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:120;display:flex;align-items:flex-start;justify-content:center;padding:12vh 16px 16px}
  .pro-box{background:#fff;border-radius:14px;width:100%;max-width:520px;max-height:70vh;overflow:auto;padding:12px;box-shadow:0 20px 50px rgba(0,0,0,.3)}
  .pro-row{display:block;width:100%;text-align:left;padding:9px 10px;border-radius:8px;font-size:14px}.pro-row[aria-selected=true]{background:#EAF3FE;color:#1E56E0;font-weight:600}
  #pro-tip{position:fixed;z-index:130;background:#1F2A44;color:#fff;font-size:12px;padding:5px 8px;border-radius:6px;pointer-events:none;max-width:240px}
  .pro-hide{display:none!important}.pro-mark{outline:3px solid #F59A23!important;outline-offset:3px}
  #pro-tour{position:fixed;left:16px;bottom:16px;z-index:125;width:min(330px,calc(100vw - 32px))}` }));

  // ---- 30. Dates and money by country ----
  const REGIONS = { 'en-IN': ['India', 'INR'], 'en-US': ['United States', 'USD'], 'en-GB': ['United Kingdom', 'GBP'], 'de-DE': ['Germany', 'EUR'], 'ar-AE': ['UAE', 'AED'], 'ja-JP': ['Japan', 'JPY'] };
  const region = () => { const r = store.get('ct_region') || navigator.language; return REGIONS[r] ? r : 'en-IN'; };
  window.civicLocale = region;
  window.civicMoney = (amount, currency = REGIONS[region()][1]) => new Intl.NumberFormat(region(), { style: 'currency', currency }).format(amount);

  // ---- 3 step complaint form (25), advanced options hidden (23), autosave (24) ----
  const form = $('btn-submit')?.closest('.card');
  if (form) {
    const top = el => { while (el && el.parentElement !== form) el = el.parentElement; return el; };
    const groups = [
      ['Describe', [top($('in-category')), top($('btn-mic')), top($('in-text')), top(document.querySelector('.smp'))]],
      ['Photos & place', [top($('in-proof')), $('proof-prev'), $('form-photos'), top($('in-title')), top($('btn-gps'))]],
      ['Review & submit', [top($('btn-submit')), $('proc')]]
    ];
    // Looked up before the fields move into step panels.
    const extras = [top(document.querySelector('.smp')), top($('in-title')), $('btn-demo')].filter(Boolean);
    const bar = make('div', { className: 'flex flex-wrap gap-2 mt-4' });
    const review = make('div', { className: 'mt-4 rounded-xl bg-soft p-4 text-sm whitespace-pre-line' });
    const nav = make('div', { className: 'flex justify-between gap-2 mt-4' });
    const back = make('button', { type: 'button', className: BTN, textContent: 'Back' });
    const next = make('button', { type: 'button', id: 'pro-next', className: 'px-6 py-2 rounded-lg bg-electric text-white font-bold', textContent: 'Next' });
    nav.append(back, next);
    let step = 0;
    const panels = groups.map(([, els]) => { const d = make('div'); d.append(...[...new Set(els.filter(Boolean))]); return d; });
    panels[2].prepend(review);
    const drafts = $('civic-offline-drafts');
    form.querySelector('h1').nextElementSibling.after(bar, ...panels, nav, ...(drafts ? [drafts] : []));
    const show = n => {
      step = n;
      panels.forEach((p, i) => p.classList.toggle('pro-hide', i !== n));
      bar.replaceChildren(...groups.map(([label], i) => make('button', { type: 'button', textContent: `${i + 1}. ${label}`,
        className: 'px-3 py-1.5 rounded-full text-sm font-bold ' + (i === n ? 'bg-electric text-white' : 'bg-soft text-royal'), onclick: () => show(i) })));
      back.classList.toggle('invisible', n === 0); next.classList.toggle('invisible', n === 2);
      if (n === 2) review.textContent = `Ward: ${$('in-ward').value}\nComplaint: ${$('in-title').value || ''} ${$('in-text').value || '(nothing written yet)'}\nPhotos attached: ${$('form-photos').querySelectorAll('img').length}`;
    };
    back.onclick = () => show(step - 1);
    next.onclick = () => { if (step === 0 && !$('in-text').value.trim()) return toast('Describe the problem', 'Speak or type a few words first.', 'amber'); show(step + 1); };
    show(0);

    const more = make('button', { type: 'button', id: 'pro-more', className: 'mt-3 text-sm font-semibold text-electric' });
    let open = false;
    const apply = () => { extras.forEach(e => e.classList.toggle('pro-hide', !open)); more.textContent = open ? '− Hide advanced options' : '+ Advanced options'; more.setAttribute('aria-expanded', open); };
    more.onclick = () => { open = !open; apply(); };
    nav.before(more); apply();

    const FIELDS = ['in-text', 'in-title', 'in-ward', 'in-lang', 'in-category', 'in-cat'];
    const key = () => 'ct_autosave_' + (session()?.dbId || 'guest');
    const note = make('p', { className: 'text-xs text-slate-500 mt-2', role: 'status' });
    nav.after(note);
    let timer, restored = null;
    const save = () => {
      if (!session()) return;
      if (!$('in-text').value.trim() && !$('in-title').value.trim()) { store.del(key()); note.textContent = ''; return; }
      store.set(key(), Object.fromEntries(FIELDS.map(f => [f, $(f).value])));
      note.textContent = 'Draft saved on this device (photos are not saved).';
    };
    const later = e => { if (FIELDS.includes(e.target.id)) { clearTimeout(timer); timer = setTimeout(save, 600); } };
    form.addEventListener('input', later); form.addEventListener('change', later);
    // Voice, samples and submit change values from code, so also check on a timer.
    let last = '';
    setInterval(() => {
      const user = session(); if (!user) return;
      if (restored !== key()) {
        restored = key(); const d = store.get(key());
        if (d && !$('in-text').value) { FIELDS.forEach(f => { if (d[f]) $(f).value = d[f]; }); note.textContent = 'Your unfinished draft was restored.'; }
        last = FIELDS.map(f => $(f).value).join('|'); return;
      }
      const now = FIELDS.map(f => $(f).value).join('|');
      if (now !== last) { last = now; save(); if (!$('in-text').value) show(0); }
    }, 1000);
  }

  // ---- 26. More filters for tracking ----
  const status = $('trk-status-filter');
  if (status) {
    const select = (id, label, options) => make('select', { id, className: 'border border-line rounded-xl px-3 py-2 text-sm bg-white', ariaLabel: label },
      make('option', { value: '', textContent: label }), ...options.map(o => make('option', { textContent: o })));
    const dept = select('trk-dept', 'All departments', ['Roads & Infrastructure', 'Water Supply', 'Electricity & Streetlights', 'Sanitation & Waste']);
    const pr = select('trk-pri', 'All priorities', ['Critical', 'High', 'Medium']);
    const clear = make('button', { type: 'button', className: BTN, textContent: 'Clear filters' });
    status.after(dept, pr, clear);
    dept.onchange = pr.onchange = () => { renderTracking(); ic(); };
    clear.onclick = () => { ['trk-search', 'trk-status-filter', 'trk-dept', 'trk-pri'].forEach(id => $(id).value = ''); renderTracking(); ic(); };
  }

  // ---- 27. Deep links: #screen or #screen/CIV-2026-000001 ----
  let wired = false;
  const link = () => {
    const id = S.view === 'tracking' ? S.trackId : S.view === 'command' ? S.cmdId : '';
    const h = '#' + S.view + (id ? '/' + encodeURIComponent(id) : '');
    if (location.hash !== h) history.replaceState(null, '', h);
  };
  async function open(hash) {
    const [view, raw] = hash.slice(1).split('/');
    if (!view || hash.includes('=') || !$('v-' + view)) return;
    const id = raw ? decodeURIComponent(raw) : '';
    if (id && view === 'command') S.cmdId = id;
    if (id && view === 'tracking') {
      S.trackId = id;
      if (!S.tickets.some(t => t.id === id)) try { const d = await window.CivicSetuAPI.findComplaintById(id); S.tickets.unshift(d.complaint); S.trackId = id; } catch (e) { toast('Not found', e.message, 'coral'); }
    }
    go(view); link();
  }
  function wire() {
    if (wired || $('login')) return; wired = true;
    const base = go;
    go = v => { base(v); link(); };
    document.addEventListener('click', () => setTimeout(link, 0));
    window.addEventListener('hashchange', () => open(location.hash));
    if (firstHash) open(firstHash).then(bulk); else link();
    events(); devices(); startTour(false);
  }

  // ---- 21. Ctrl+K / Cmd+K ----
  let palette;
  function openPalette() {
    if (palette || $('login')) return;
    const opener = document.activeElement;
    const input = make('input', { className: 'w-full border border-line rounded-lg px-3 py-2', placeholder: 'Go to a screen, find a complaint, run an action…', ariaLabel: 'Command search' });
    const list = make('div', { role: 'listbox' });
    palette = make('div', { className: 'pro-back' }, make('div', { className: 'pro-box', role: 'dialog', ariaLabel: 'Command palette' }, input, list));
    const items = [
      ...NAV.map(n => ['Go to ' + n[1], () => go(n[0])]),
      ...S.tickets.slice(0, 200).map(t => [`${t.id} · ${t.summary}`, () => { S.trackId = t.id; go('tracking'); }]),
      ['Replay the tour', () => startTour(true)],
      ['Copy a link to this screen', () => navigator.clipboard?.writeText(location.href).then(() => toast('Link copied', location.hash, 'emer'))],
      ['Log out', () => window.CivicSetuAPI.logout()]
    ];
    let shown = [], at = 0;
    const close = () => { palette.remove(); palette = null; opener?.focus(); };
    const draw = () => {
      shown = items.filter(i => i[0].toLowerCase().includes(input.value.toLowerCase())).slice(0, 12);
      at = Math.max(0, Math.min(at, shown.length - 1));
      list.replaceChildren(...(shown.length ? shown.map((i, k) => { const b = make('button', { type: 'button', className: 'pro-row', textContent: i[0], role: 'option', onclick: () => { close(); i[1](); } }); b.setAttribute('aria-selected', k === at); return b; }) : [make('p', { className: 'pro-row', textContent: 'No matches' })]));
    };
    input.oninput = () => { at = 0; draw(); };
    input.onkeydown = e => {
      if (e.key === 'ArrowDown') at++; else if (e.key === 'ArrowUp') at--;
      else if (e.key === 'Enter' && shown[at]) { const run = shown[at][1]; close(); return run(); }
      else if (e.key === 'Escape') return close(); else if (e.key !== 'Tab') return;
      e.preventDefault(); draw();
    };
    palette.onclick = e => { if (e.target === palette) close(); };
    document.body.append(palette); draw(); input.focus();
  }
  document.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); } });
  const search = make('button', { type: 'button', id: 'pro-search', className: 'p-2 rounded-lg border border-line text-xs font-bold', textContent: '⌘K', ariaLabel: 'Open command palette', onclick: openPalette });
  $('btn-bell')?.before(search);

  // ---- 22. Onboarding tour ----
  function startTour(force) {
    const user = session(); if (!user || $('pro-tour')) return;
    const key = 'ct_tour_' + user.role;
    if (!force && store.get(key)) return;
    const steps = [
      ['#nav', 'Your screens are listed here. On a phone, open them with the menu button.'],
      ['#pro-search', 'Press Ctrl+K (⌘K on Mac) or this button to jump anywhere or find a complaint.'],
      user.role === 'citizen' ? ['#cam-btn', 'Start a complaint with a photo of the problem.'] : user.role === 'officer' ? ['#cmd-q', 'Your work queue. Tick several complaints to act on them together.'] : ['#dept-grid', 'Department performance at a glance.'],
      ['#btn-bell', 'Alerts and updates appear here.']
    ];
    let i = 0, mark;
    const text = make('p', { className: 'text-sm' }), next = make('button', { type: 'button', className: 'px-3 py-2 rounded-lg bg-electric text-white text-sm font-bold' });
    const card = make('div', { id: 'pro-tour', className: 'card p-4 space-y-3', role: 'dialog', ariaLabel: 'Quick tour' }, text,
      make('div', { className: 'flex justify-between' }, make('button', { type: 'button', className: BTN, textContent: 'Skip tour', onclick: () => end() }), next));
    const end = () => { mark?.classList.remove('pro-mark'); card.remove(); store.set(key, true); };
    const show = () => {
      mark?.classList.remove('pro-mark');
      mark = document.querySelector(steps[i][0]); mark?.classList.add('pro-mark');
      text.textContent = `${i + 1} of ${steps.length}. ${steps[i][1]}`;
      next.textContent = i === steps.length - 1 ? 'Done' : 'Next';
    };
    next.onclick = () => { if (++i === steps.length) end(); else show(); };
    document.body.append(card); show();
  }

  // ---- 28. Tooltips (hover and keyboard focus) ----
  const TIPS = { 'btn-menu': 'Open the menu', 'btn-bell': 'Show alerts', 'pro-search': 'Search and commands (Ctrl+K)', 'btn-mic': 'Speak your complaint', 'btn-demo': 'Play a sample voice complaint',
    'btn-submit': 'Send this complaint', 'btn-save-draft': 'Keep a copy on this device', 'btn-gps': 'Attach your current location', 'cam-btn': 'Take or upload a photo', orb: 'Speak your problem',
    'c-mic': 'Speak your message', 'c-send': 'Send message', 'c-reset': 'Clear this chat', 'lg-verify': 'Check the hash chain on screen', 'lg-tamper': 'Demo: edit an entry to see it detected',
    'trk-db-lookup': 'Fetch this ID from the server', w2: 'Demo: move the clock 2 hours', w6: 'Demo: move the clock 6 hours', 'btn-logout-hdr': 'Sign out on this device', 'acc-big': 'Make text bigger', 'acc-hc': 'Increase contrast', 'acc-tts': 'Read replies aloud' };
  const DATA = { act: { accept: 'Take ownership of this complaint', start: 'Mark work as started', resolve: 'Send proof to the citizen', ext: 'Ask for more time', ext_ok: 'Approve the extra time', retake: 'Remove these photos' },
    verify: { confirm: 'Close the complaint', reopen: 'Send it back to the officer', reject: 'Report false evidence' } };
  const tipFor = b => TIPS[b.id] || DATA.act[b.dataset.act] || DATA.verify[b.dataset.verify] ||
    (b.dataset.upvote ? 'Tell the officer you see this too' : b.dataset.track ? 'Open this complaint' : b.dataset.go ? 'Open this screen' : b.getAttribute('aria-label') || b.textContent.trim().slice(0, 60));
  let tip;
  const hide = () => { tip?.remove(); tip = null; };
  const show = e => {
    const b = e.target.closest?.('button'); hide(); if (!b || b.closest('.pro-back')) return;
    const words = tipFor(b); if (!words) return;
    tip = make('div', { id: 'pro-tip', role: 'tooltip', textContent: words }); document.body.append(tip);
    const r = b.getBoundingClientRect();
    tip.style.left = Math.max(8, Math.min(innerWidth - tip.offsetWidth - 8, r.left + r.width / 2 - tip.offsetWidth / 2)) + 'px';
    tip.style.top = (r.bottom + 40 > innerHeight ? r.top - tip.offsetHeight - 6 : r.bottom + 6) + 'px';
  };
  document.addEventListener('mouseover', show); document.addEventListener('focusin', show);
  document.addEventListener('click', hide, true); window.addEventListener('scroll', hide, true);

  // ---- 29. Bulk actions in the officer command center ----
  const picked = new Set();
  const tools = make('div', { id: 'pro-bulk', className: 'card p-3 flex flex-wrap items-center gap-2' });
  async function runBulk(action) {
    let done = 0; const failed = [];
    for (const id of [...picked]) {
      try { await api(`/complaints/${encodeURIComponent(id)}/action`, { method: 'POST', body: JSON.stringify({ action }) }); done++; picked.delete(id); }
      catch { failed.push(id); }
    }
    await window.CivicSetuAPI.hydrateFromBackend(); bulk();
    toast('Bulk action finished', `${done} updated` + (failed.length ? `, ${failed.length} not allowed or failed` : ''), failed.length ? 'amber' : 'emer');
  }
  function bulk() {
    const queue = $('cmd-q'); if (!queue) return;
    if (!tools.isConnected) queue.before(tools);
    tools.classList.add('lg:col-span-12');
    for (const card of queue.querySelectorAll('[data-cmd-select]')) {
      if (card.querySelector('input')) continue;
      const id = card.dataset.cmdSelect;
      const box = make('input', { type: 'checkbox', className: 'w-4 h-4 mr-2', checked: picked.has(id), ariaLabel: 'Select ' + id });
      box.onclick = e => { e.stopPropagation(); box.checked ? picked.add(id) : picked.delete(id); bulk(); };
      box.onkeydown = e => e.stopPropagation();
      card.prepend(box);
    }
    const all = [...queue.querySelectorAll('[data-cmd-select]')];
    const btn = (label, fn, needs = true) => make('button', { type: 'button', className: BTN + ' disabled:opacity-40', textContent: label, disabled: needs && !picked.size, onclick: fn });
    tools.replaceChildren(make('b', { className: 'text-sm mr-auto', textContent: `${picked.size} selected` }),
      btn('Select all', () => { all.forEach(c => { picked.add(c.dataset.cmdSelect); c.querySelector('input').checked = true; }); bulk(); }, false),
      btn('Clear', () => { picked.clear(); all.forEach(c => c.querySelector('input').checked = false); bulk(); }),
      btn('Accept', () => runBulk('accept')), btn('Start work', () => runBulk('start')),
      btn('Copy IDs', () => navigator.clipboard?.writeText([...picked].join('\n')).then(() => toast('Copied', `${picked.size} IDs`, 'emer'))));
  }
  if ($('cmd-q')) new MutationObserver(bulk).observe($('cmd-q'), { childList: true });

  // ---- 8. Logged-in devices, plus the country setting ----
  const settings = document.querySelector('#v-settings > .card');
  const devicesBox = make('div', { className: 'pt-3 border-t border-line space-y-2' });
  if (settings) {
    const pick = make('select', { id: 'pro-region', className: 'mt-1 w-full border border-line rounded-lg px-3 py-2.5 font-normal' },
      ...Object.entries(REGIONS).map(([k, [name, cur]]) => make('option', { value: k, textContent: `${name} (${cur})` })));
    pick.value = region();
    const sample = make('span', { className: 'block text-xs text-slate-500 font-normal' });
    const preview = () => { sample.textContent = `Example: ${new Date().toLocaleDateString(region())} · ${window.civicMoney(125000)}`; };
    pick.onchange = () => { store.set('ct_region', pick.value); preview(); renderAll(); }; preview();
    settings.append(make('label', { className: 'block text-sm font-semibold' }, 'Country format for dates and money', pick, sample), devicesBox);
  }
  async function devices() {
    if (!settings || !session()) return;
    try {
      const { sessions } = await api('/sessions');
      const out = async id => { try { await api('/sessions/' + id, { method: 'DELETE' }); } catch (e) { toast('Not done', e.message, 'coral'); } devices(); };
      devicesBox.replaceChildren(make('h3', { className: 'font-extrabold', textContent: 'Logged-in devices' }),
        ...sessions.map(s => make('div', { className: 'flex justify-between gap-3 text-sm border border-line rounded-lg p-2' },
          make('div', { className: 'min-w-0' }, make('p', { className: 'font-semibold break-words', textContent: (s.current ? 'This device · ' : '') + (s.user_agent || 'Unknown device') }),
            make('p', { className: 'text-xs text-slate-500', textContent: `${s.ip || ''} · signed in ${new Date(s.created_at).toLocaleString(region())}` })),
          ...(s.current ? [] : [make('button', { type: 'button', className: BTN, textContent: 'Sign out', onclick: () => out(s.id) })]))),
        ...(sessions.length > 1 ? [make('button', { type: 'button', className: BTN, textContent: 'Sign out all other devices', onclick: () => out('others') })] : []));
    } catch (e) { devicesBox.textContent = e.message; }
  }
  document.addEventListener('click', e => { if (e.target.closest('[data-go=settings]')) devices(); });

  // ---- 16. Live updates (fetch is used so the token stays out of the URL) ----
  let streaming = false;
  async function events() {
    if (streaming || !session()) return; streaming = true;
    let wait;
    try {
      const r = await fetch('/api/events', { headers: { Authorization: 'Bearer ' + session().token } });
      if (r.status === 401) return;
      if (r.ok) {
        const reader = r.body.getReader(), decoder = new TextDecoder();
        for (;;) {
          const { value, done } = await reader.read(); if (done) break;
          if (decoder.decode(value).includes('"changed"')) { clearTimeout(wait); wait = setTimeout(() => window.CivicSetuAPI.hydrateFromBackend(), 500); }
        }
      }
    } catch {}
    streaming = false;
    setTimeout(events, 5000);
  }

  if ($('login')) new MutationObserver((_, o) => { if (!$('login')) { o.disconnect(); wire(); } }).observe(document.body, { childList: true });
  else wire();
})();
