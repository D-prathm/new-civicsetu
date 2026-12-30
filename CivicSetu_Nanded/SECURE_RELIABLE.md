# Security, reliability and UI upgrade

## Before you deploy
1. Back up the Supabase database. Migration `008_secure_reliable.sql` runs on start and only adds things.
2. Rotate every secret that was in the shared `backend/.env` (database password, Gemini key, staff codes, passcodes).
3. Set in Render (generate keys with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`):
   - `DATA_KEY`: encrypts phone and address. **Keep a safe copy. If it is lost, those values cannot be recovered.** Then run `node encrypt-existing.js` once.
   - `AUDIT_KEY`, `URL_SIGNING_KEY`
   - `DB_CA_CERT`: the database CA certificate, so the server is verified
   - `ADMIN_IPS` (optional): comma-separated addresses allowed to use admin endpoints
4. After deploying, check Settings > Logged-in devices shows your real IP. If it shows a proxy address, raise `TRUST_PROXY` before setting `ADMIN_IPS`.

## Not solved by code
| Item | What it needs |
|---|---|
| Full WAF | A proxy such as Cloudflare in front of a custom domain. The in-app filter only blocks obvious probes. |
| Network-level outbound rules | A host with egress firewall rules. The allow-list covers the app's own `fetch` calls. |
| Admin identity gateway | A service such as Cloudflare Access. |
| mTLS between services | There is one service. Database client certificates are supported if your database accepts them. |
| Multiple regions | A paid instance per region, a database replication plan, and shared storage for limits, cache and events. |
| Service discovery | Only needed once there are several services. |

## Limits to know
- Rate limits, cache, job queues and live events live in memory, so they assume one instance. A restart clears them.
- The audit log detects edits and blocks them by trigger. A database owner can remove the trigger, and removal of the newest entries is only detectable if you note the `head` value from `/api/audit/verify` somewhere else.
- Not encrypted: names, location, photos, and the phone/address copy in Supabase Auth user metadata.
- Signed photo links apply to the main app. The standalone accountability page still sends its photos inline.
- Archived complaints leave the feed but are kept and can still be opened by ID.

## Tests
`npm test`, then with `DATABASE_URL` pointing to a throwaway database: `npm run test:secure`.
