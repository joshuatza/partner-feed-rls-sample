# partner-feed-rls-sample

[![CI](https://github.com/joshuatza/partner-feed-rls-sample/actions/workflows/ci.yml/badge.svg)](https://github.com/joshuatza/partner-feed-rls-sample/actions/workflows/ci.yml)

Product feeds from three invented partners, loaded into Postgres on a local Supabase stack,
with row-level security on everything a client can reach. It proves three things, each by a test:
each user sees only their own data; feeds are cleaned, deduplicated and loaded idempotently;
a stale or failing feed is visible, and a logging failure can never cost a data update.

Built as a work sample in December 2026. Written with Claude Code, reviewed by me.
It is not production code, and no real partner, client or data is involved.

## Quick start

Prerequisites: Node 22.12 or newer, and Docker running. The Supabase CLI (3.5.0) is a pinned
dev dependency, so there is nothing else to install and no key to copy.

```sh
npm ci
npm run db:start     # local Supabase stack; applies supabase/migrations and seed.sql
npm test             # RLS tests as real signed-in clients, ingestion tests against Postgres
npm run lint && npm run typecheck
```

Try the ingestion by hand:

```sh
npm run ingest -- alpha-outdoor fixtures/alpha-outdoor.csv
npm run ingest -- beta-home fixtures/beta-home.json
npm run ingest -- gamma-books fixtures/gamma-books.ndjson
npm run ingest -- gamma-books fixtures/gamma-books.ndjson   # again: 0 inserted, 0 updated
npm run feeds:status                                        # exits 1 if any partner is stale
npm run db:stop
```

Connection settings are read from `supabase status` at run time (`src/env.ts`). To point at
another database, set the variables listed in `.env.example`.

## Where to look

| Path | What it holds |
| --- | --- |
| `supabase/migrations/*_schema.sql` | Tables, the two views, and each index with the reason it exists |
| `supabase/migrations/*_access.sql` | Grants and RLS policies |
| `src/adapters.ts` | One adapter per partner: file format and field names, nothing else |
| `src/ingest.ts` | Validation, deduplication, the upsert transaction, the run log |
| `src/commands.ts`, `src/cli.ts` | `ingest` and `feeds:status` |
| `test/rls.test.ts` | Two real users, signed in through `supabase-js` |
| `test/ingest.test.ts` | Idempotency, rejects, threshold, deactivation, log failure, staleness |

## Design notes

**Hash-based upsert.** Every normalised row gets a SHA-256 of its content. The upsert's
conflict branch only fires when the hash differs (or the product is coming back), so loading
the same file twice writes nothing the second time: no new row versions, no `updated_at`
churn, and `rows_updated` means what it says. Counting is done in the same statement.

**Reject threshold.** One bad row should not block a feed, so invalid rows go to
`feed_rejects` with a reason and the run carries on. But a file where many rows fail usually
means the partner changed its format, and loading the remainder would deactivate every
product whose row failed to parse. Over 20% rejected (configurable), the run aborts before
touching `products`. A product whose row is rejected in an accepted run keeps its last good
version rather than being deactivated.

**Run log after the commit.** Product writes for a run are one transaction. The `feed_runs`
row (with its rejects) is written afterwards in a separate statement. If the two shared a
transaction, a failure to write the log would roll back a good data update. Written this
way, the worst case is data that is current but a run that is unrecorded: the command exits
non-zero and says so, and `partner_freshness` reports the partner as stale. The failure
mode is a false alarm, never silent data loss.

**Freshness.** `partner_freshness` compares the last successful run with the partner's
`expected_interval`, using the database clock for both. Aborted and failed runs are logged
but do not count, and a partner that has never succeeded is stale.

**RLS choices.**
- RLS is enabled on every table in `public`; a test reads the catalog and fails if one is missing.
- Two layers, both deny by default: explicit grants (auto-exposure of new tables is turned
  off in `supabase/config.jsonc`) and policies. `partners`, `feed_runs`, `feed_rejects` and
  `partner_freshness` have neither, so no client can read them.
- `saved_items` policies are scoped `to authenticated` and compare `(select auth.uid())` with
  `user_id`; the insert policy has a `with check`, so a user cannot save an item under
  someone else's id. There is no update policy because there is nothing to update.
- `products` is read-only for clients, and only active rows are visible.
- `saved_items_with_product` is created with `security_invoker = true`. A view otherwise
  runs with its owner's rights, which would bypass RLS and return every user's rows.
- Ingestion uses a direct Postgres connection as the table owner. The secret key appears
  only in test setup, to create and delete the two test users; every query under test runs
  through a client built with the publishable key.

## Known limits

- Decimal prices are assumed to have two decimal places, which is true of the fixture
  currencies but not of all ISO 4217 currencies.
- A whole feed is read into memory and sent as one statement. Fine for fixtures, not for
  large feeds.
- A malformed line has no readable SKU, so its product is treated as missing from that run.

## What I would add for production

- **Scheduling and retries:** a scheduler per partner driven by `expected_interval`, with
  bounded retries and backoff for fetch errors.
- **Alerting on `partner_freshness`:** page or post when `is_stale` flips, and on runs that
  abort or fail, rather than relying on someone running `feeds:status`.
- **Large feeds through a staging table:** `COPY` into an unlogged staging table and merge
  from there, instead of holding the file in memory.
- **Storage bucket policies:** if product images were mirrored into Supabase Storage, the
  buckets would need the same deny-by-default treatment as the tables.
- **Retention for inactive products:** a rule for how long inactive rows are kept, and what
  happens to the saved items that point at them.

## Licence

MIT. See [LICENSE](LICENSE).
