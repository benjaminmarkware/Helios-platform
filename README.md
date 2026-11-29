# Helios Platform

The engine behind Helios's senior-led fund administration: a double-entry ledger, investor capital accounts and the engines that post capital calls, distributions and quarter-end closes — with accuracy enforced by the system, not by diligence.

- **Spec:** [`docs/SPEC.md`](docs/SPEC.md)
- **Rules for every build session:** [`CLAUDE.md`](CLAUDE.md)
- **Definition of done for Milestone 1:** [`tests/acceptance/m1-scenario.yaml`](tests/acceptance/m1-scenario.yaml)

## Status

Milestone 1: build steps 1–6 done — foundations, ledger service, registry under maker-checker, capital calls and distributions (with payments and notices), and the quarter-end close (receipts, valuation, allocation, close checklist, lock, capital statements). Every pull request runs the tests automatically; a green tick means every rule still holds and the acceptance figures still reconcile.

## Running locally (developers)

Requires Node 22+ and Postgres 16+.

```bash
npm ci
cp .env.example .env              # then point the URLs at your local Postgres
npm run db:migrate                # applies src/db/migrations to DATABASE_URL
npm test                          # rebuilds TEST_DATABASE_URL and runs every test
```
