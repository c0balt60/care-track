Still in progress for full quickstart guide.

Primary tools you need installed:
- pnpm
- nodejs
- Docker (Docker Desktop on macOS/Windows, or Docker Engine with the Compose plugin on Linux)

follow the instructions in README.md

Quickstart:

Install dependencies
```bash
pnpm i
```

Create your local env file (gitignored). It already has working values for local dev,
including a dev-only `BETTER_AUTH_SECRET`.
```bash
cp .env.example .env
```

Start Postgres and Mailpit
```bash
docker compose up -d
```

Create the database tables (users, sessions, appointments, ...). Run this again whenever
you pull new files in `drizzle/`, or pages crash with errors like `relation "users" does not exist`.
```bash
pnpm exec drizzle-kit migrate
```

Fill the database with test data. This WIPES local data first.
```bash
pnpm db:seed
```
Seeded logins all use the password `password123`:
`patient@caretrack.test`, `practitioner@caretrack.test`, `staff@caretrack.test`, `staff2@caretrack.test`, `admin@caretrack.test`.

The seed includes 200 referrals between the demo clinics, in every status. To try both sides of one:
`staff@` and `practitioner@` belong to Northside Clinic, `staff2@` to Glebe Family Health, which gets
many of Northside's referrals. Log in as each in a separate browser or private window.

Reminders for the seeded referrals count as already sent, so the daily cron doesn't email about them.
Moving a referral gives it a new due time, which gets its own reminder. To try reminder emails right away:
```bash
docker compose exec postgres psql -U caretrack -c "UPDATE referrals SET reminder_sent_at = NULL"
```
then call the cron route with your `CRON_SECRET` and read the emails in Mailpit.

Run dev
```bash
pnpm dev
```

## If the server crashes

| Symptom | Fix |
|---|---|
| `relation "..." does not exist` | Run `pnpm exec drizzle-kit migrate` |
| `ECONNREFUSED` on port 5432 | Postgres isn't running: `docker compose up -d` (on macOS with Colima, run `colima start` first) |
| Better Auth error about a missing secret | Your `.env` predates the dev secret: copy the `BETTER_AUTH_SECRET` line from `.env.example` and restart `pnpm dev` |
| Can't log in with the test accounts | Run `pnpm db:seed`. **It wipes every table** (appointments, payments, ...), so only run it against your local Docker database, never one with data you want to keep |

## Deployed server (Vercel)

GitHub Actions secrets don't reach the deployed app; CI only lints, tests and builds.
Set these in Vercel → Settings → Environment Variables, then redeploy:

- `BETTER_AUTH_SECRET`: a fresh value from `openssl rand -base64 32`, never the dev one from `.env.example`
- `BETTER_AUTH_URL`: the deployed address, e.g. `https://<app>.vercel.app`
- `DATABASE_URL`: the production (Neon) pooled connection string
- `DATABASE_URL_UNPOOLED`: the production (Neon) direct connection string, used by migrations

Previews need their own database and secret; see [Preview deploys](auth-setup.md#preview-deploys).

Every Vercel deploy (Production and Preview) runs migrations before building:
`vercel.json` sets `buildCommand` to `pnpm db:migrate && pnpm build`. If a migration
fails, the build fails and the old deployment stays live.

The old deployment keeps serving traffic while the new one builds, so it runs against
the already-migrated schema for a minute or two. Write migrations that the previous
code can survive: add columns as nullable (or with a default) first, and drop or rename
columns in a later deploy, after no code reads them.

### Showcase data

Production is a public demo of the patient side. Every production deploy refreshes the demo data
automatically (`vercel.json` runs `pnpm db:migrate && pnpm db:demo && pnpm build`): 8 clinics and
25 practitioners across Canada, plus one patient login (`patient@caretrack.test` / `password123`)
that already has upcoming, past and cancelled appointments, and 200 referrals between the demo clinics,
a few of them for that patient. It creates **no** practitioner, staff or admin logins (`staff2@` is
`pnpm db:seed` only, like the others). Preview builds skip it.

Demo rows have `is_demo = true` and show a "Demo data" badge next to the practitioner's name.
The refresh only replaces demo data: demo clinics, practitioners and patients, every appointment
with a demo practitioner or patient (including ones visitors booked), every referral for a demo
patient or to or from a demo clinic, and the demo patient login.
Real sign-ups, practitioners and their appointments are left alone. Demo clinics, practitioners and
referrals keep the same ids every time, so links to them keep working. Because appointment dates count
from the day it runs, redeploying also keeps the demo patient's "upcoming" list current.

To refresh by hand without a deploy:
```bash
DATABASE_URL_UNPOOLED="<production unpooled url>" SEED_CONFIRM_HOST=<that url's host> pnpm db:demo
```

To migrate by hand (e.g. to retry), run from your machine:
```bash
DATABASE_URL_UNPOOLED="<production unpooled url>" pnpm exec drizzle-kit migrate
```
Use Neon's **unpooled** (direct) connection string; migrations don't work well through the pooler.
Set `DATABASE_URL_UNPOOLED`, not `DATABASE_URL`: `drizzle.config.ts` prefers it, so if it's
already set in your environment (e.g. from `vercel env pull`), setting only `DATABASE_URL`
would quietly migrate whatever database that points to instead.

Each Vercel environment (Production, Preview) should get its own generated `BETTER_AUTH_SECRET`.

## Local services

| Service  | Address                 | Used for                              |
|----------|-------------------------|---------------------------------------|
| Postgres | `localhost:5432`        | App database (`DATABASE_URL`)         |
| Mailpit  | `localhost:1025` (SMTP) | Catches outgoing email                |
| Mailpit  | http://localhost:8025   | Web inbox to read the caught emails   |

Useful commands:

```bash
docker compose ps        # are the services running and healthy?
docker compose logs -f   # follow service logs
docker compose down      # stop services (database data is kept)
docker compose down -v   # stop and DELETE the database volume
```

If port 5432 is already taken (for example by a Postgres you installed directly),
set `POSTGRES_PORT` in `.env` to another port and update the port in `DATABASE_URL` to match.
