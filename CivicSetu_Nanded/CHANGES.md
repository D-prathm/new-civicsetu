# Changes (30 Dec 2026)
- Officers: assigned officer or same-department officer can act (backend/security.js `canHandle`); other departments are rejected and no longer see those complaints in /api/state.
- /api/users now requires a senior login (it was public).
- Schematic map toggle removed; real map only.
- Accountability menu item hidden for the commissioner; Register buttons removed for staff in index.html.

Tested: authorization assertions; npm test, test:sla, test:policy, test:ext3; syntax checks.
Not tested: browser, live database, officer actions end to end.
Not done: "Request is blocked" / V1-V4, AI chatbot and languages, department classification, other items. Schematic SVG drawing code is still present but unreachable. Department workflow task routes not reviewed for the new officer rule.
No new SQL migration or environment variables. backend/.env is excluded from the zip: keep your own copy.
- Water Operations Cell complaints now reach V. Deshpande. No officer account covers Sewer Maintenance or Health Inspection.
