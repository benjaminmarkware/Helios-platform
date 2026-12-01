# Helios Platform

The engine behind Helios's senior-led fund administration: a double-entry ledger, investor capital accounts and the engines that post capital calls, distributions and quarter-end closes — with accuracy enforced by the system, not by diligence.

- **Spec:** [`docs/SPEC.md`](docs/SPEC.md)
- **Rules for every build session:** [`CLAUDE.md`](CLAUDE.md)
- **Definition of done for Milestone 1:** [`tests/acceptance/m1-scenario.yaml`](tests/acceptance/m1-scenario.yaml)

## Status

**Milestone 2 in progress: management fees done** (terms, offsets, quarterly fee run, paying the manager, reversals). **Milestone 1: all eight build steps done.** The acceptance scenario runs end to end: capital call, distribution and quarter-end to the cent; every control in step 4 refused with a clear reason and recorded; service levels measured by the system. Built: foundations, ledger service, registry under maker-checker, capital calls and distributions (with payments and notices), the quarter-end close (receipts, valuation, allocation, close checklist, lock, capital statements), and a plain admin interface. Every pull request runs the tests automatically; a green tick means every rule still holds and the acceptance figures still reconcile.

## Running locally (developers)

Requires Node 22+ and Postgres 16+.

```bash
npm ci
cp .env.example .env              # then point the URLs at your local Postgres
npm run db:migrate                # applies src/db/migrations to DATABASE_URL
npm test                          # rebuilds TEST_DATABASE_URL and runs every test
```

## Admin screens (local test mode)

```bash
docker run -d --name helios-pg -e POSTGRES_PASSWORD=local -p 5432:5432 postgres:16   # once
DATABASE_URL=postgres://postgres:local@localhost:5432/postgres npm run admin
```

Open http://127.0.0.1:3000 and sign in as **Pat Preparer** in one browser and **Alex Approver** in another (or a private window). Whatever one person prepares, the other must approve.

Local test mode has **no passwords**: anyone who can open the page can be anyone. It therefore refuses to start with `NODE_ENV=production`, listens only on this machine, and only connects to a database on this machine. Test data only. Real sign-in comes before anything is hosted.
