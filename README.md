# Effective Behavioral Approach – ABA Platform (MVP)

Child-centered ABA practice platform: child profiles, goals, AI-style (template-based) social stories and behavior plans, one-tap data collection, scheduling, session notes with BCBA sign-off.

Requires **Node 24**. Local development can use built-in `node:sqlite`. The production API installs the pinned PostgreSQL driver.

## Run locally
```
npm start        # http://localhost:3000
npm test         # starts its own server
```
Demo logins (password `password`): `bcba@eba.test`, `rbt@eba.test`, `parent@eba.test`.

## Run the separate web and API services

`npm run start:split` starts both services behind a local, same-origin gateway at
`http://127.0.0.1:3000`. The gateway routes `/api`, `/api/*` and the legacy
`/s` routes to the API. It sends the remaining routes to the web service.

Build each deployment image from the repository root:

```sh
docker build -f apps/web/Dockerfile -t eba-web .
docker build -f Dockerfile.api -t eba-api .
node --test scripts/test-split.js
```

The web serves content-versioned asset URLs. The API exposes its compatibility
version in `X-EBA-API-Contract`. The root `Dockerfile` still builds the existing
combined service. Before starting the standalone API against PostgreSQL, run
`node scripts/migrate-postgres.js` from the API image using the migration owner's
`DATABASE_URL`. Set `EBA_POSTGRES_RUNTIME_ROLE` to the existing restricted login
to grant its application and audit privileges. Start the API with that restricted
login's own database URL. The API verifies the schema and audit permissions at startup.

The [field API contract](packages/api-contract/openapi.yaml) covers RBT identity,
assigned clients and assigned appointments.

## Deploy to Vercel
1. Push this repo to GitHub.
2. In Vercel: **Add New → Project → import the repo**. No build settings needed (`vercel.json` handles it).
3. Add environment variable `SESSION_SECRET` = a long random string (e.g. `openssl rand -hex 32`).
4. Deploy.

> ⚠️ **Demo only on Vercel.** Serverless storage is ephemeral: the SQLite database lives in `/tmp`, is re-seeded with demo data on cold starts, and is not shared between instances. Changes can disappear.
> To go beyond a demo, replace the DB layer in `server.js` with a hosted database (Neon, Turso, Supabase).

## PHI / HIPAA
Do **not** enter real client data. Real use requires a hosting plan with a signed BAA (Vercel offers this only on Enterprise), a persistent encrypted database, audit logging, and BAAs with any AI provider. Change the demo passwords and seed data before any real use.

## Structure
- `server.js` – API + static fallback (exported as a handler for Vercel)
- `api/[...slug].js` – Vercel function entry
- `lib/generators.js` – template generators for stories, plans, notes; unit calculation
- `public/` – single-page front end
