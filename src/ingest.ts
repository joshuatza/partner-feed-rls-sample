import { createHash } from 'node:crypto';
import type { Client } from 'pg';
import { z } from 'zod';
import type { Adapter } from './adapters.ts';

const text = z.string().trim().min(1);
const httpsUrl = z
  .string()
  .trim()
  .pipe(z.url({ protocol: /^https$/, error: 'must be an https URL' }));

/** The single shape every partner row must reach before it may touch `products`. */
export const Product = z.object({
  partner_sku: text,
  title: text,
  price_minor: z.int({ error: 'missing or invalid price' }).min(0).max(2_147_483_647),
  currency: z.string().regex(/^[A-Z]{3}$/, { error: 'must be an ISO 4217 code' }),
  url: httpsUrl,
  image_url: httpsUrl.nullable(),
});
export type Product = z.infer<typeof Product>;
type HashedProduct = Product & { content_hash: string };

export interface Reject {
  line_number: number;
  reason: string;
  raw_row: string;
}

export interface Run {
  partner_id: string;
  started_at: Date;
  status: 'succeeded' | 'aborted' | 'failed';
  rows_read: number;
  rows_rejected: number;
  rows_duplicate: number;
  rows_inserted: number;
  rows_updated: number;
  rows_unchanged: number;
  rows_deactivated: number;
  error: string | null;
}

export type LogWriter = (db: Client, run: Run, rejects: Reject[]) => Promise<void>;

export interface IngestOptions {
  partnerSlug: string;
  adapter: Adapter;
  content: string;
  /** Abort the run when more than this share of rows is rejected. */
  maxRejectRatio?: number;
  /** Injectable so a test can force the log write to fail. */
  writeLog?: LogWriter;
}

export interface IngestResult {
  run: Run;
  /** Set when the run log could not be written. Product changes, if any, are still committed. */
  logError: string | null;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const contentHash = (p: Product): string =>
  createHash('sha256')
    .update(JSON.stringify([p.title, p.price_minor, p.currency, p.url, p.image_url]))
    .digest('hex');

// `existing` is read from the same snapshot as the insert, so it tells inserts from updates.
// The WHERE on the conflict branch is what makes a re-run a no-op: an unchanged row gets no
// new row version and keeps its updated_at. A returning product is reactivated here.
const UPSERT = `
  with incoming as (
    select * from jsonb_to_recordset($2::jsonb) as i (
      partner_sku text, title text, price_minor integer, currency text,
      url text, image_url text, content_hash text)
  ),
  existing as (
    select partner_sku from products where partner_id = $1::uuid
  ),
  upserted as (
    insert into products
      (partner_id, partner_sku, title, price_minor, currency, url, image_url, content_hash)
    select $1::uuid, partner_sku, title, price_minor, currency, url, image_url, content_hash
    from incoming
    on conflict (partner_id, partner_sku) do update set
      title = excluded.title, price_minor = excluded.price_minor, currency = excluded.currency,
      url = excluded.url, image_url = excluded.image_url, content_hash = excluded.content_hash,
      is_active = true, updated_at = now()
    where products.content_hash <> excluded.content_hash or not products.is_active
    returning partner_sku
  )
  select count(*) filter (where e.partner_sku is null)::int as inserted,
         count(e.partner_sku)::int as updated
  from upserted u left join existing e using (partner_sku)`;

const DEACTIVATE_MISSING = `
  update products set is_active = false, updated_at = now()
  where partner_id = $1::uuid and is_active and partner_sku <> all ($2::text[])`;

/** All product writes of one run, in one transaction. */
async function writeProducts(db: Client, partnerId: string, products: HashedProduct[], presentSkus: string[]) {
  await db.query('begin');
  try {
    // One run per partner at a time: a concurrent run waits here instead of interleaving.
    await db.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [partnerId]);
    const upsert = await db.query<{ inserted: number; updated: number }>(UPSERT, [partnerId, JSON.stringify(products)]);
    const deactivate = await db.query(DEACTIVATE_MISSING, [partnerId, presentSkus]);
    await db.query('commit');
    const { inserted = 0, updated = 0 } = upsert.rows[0] ?? {};
    return {
      rows_inserted: inserted,
      rows_updated: updated,
      rows_unchanged: products.length - inserted - updated,
      rows_deactivated: deactivate.rowCount ?? 0,
    };
  } catch (error) {
    await db.query('rollback');
    throw error;
  }
}

/** One statement, so a run and its rejects are logged together or not at all. */
export const writeRunLog: LogWriter = async (db, run, rejects) => {
  await db.query(
    `with run as (
       insert into feed_runs (partner_id, started_at, finished_at, status, rows_read, rows_rejected,
         rows_duplicate, rows_inserted, rows_updated, rows_unchanged, rows_deactivated, error)
       values ($1, $2, now(), $3, $4, $5, $6, $7, $8, $9, $10, $11)
       returning id
     )
     insert into feed_rejects (run_id, line_number, reason, raw_row)
     select run.id, r.line_number, r.reason, r.raw_row
     from run cross join unnest($12::int[], $13::text[], $14::text[]) as r (line_number, reason, raw_row)`,
    [
      run.partner_id, run.started_at, run.status, run.rows_read, run.rows_rejected, run.rows_duplicate,
      run.rows_inserted, run.rows_updated, run.rows_unchanged, run.rows_deactivated, run.error,
      rejects.map((r) => r.line_number), rejects.map((r) => r.reason), rejects.map((r) => r.raw_row),
    ],
  );
};

export async function ingest(db: Client, options: IngestOptions): Promise<IngestResult> {
  // Timestamps come from the database clock, the same clock partner_freshness compares against.
  const lookup = await db.query<{ id: string; started_at: Date }>(
    'select id, clock_timestamp() as started_at from partners where slug = $1',
    [options.partnerSlug],
  );
  const partner = lookup.rows[0];
  if (!partner) throw new Error(`unknown partner "${options.partnerSlug}"`);

  const run: Run = {
    partner_id: partner.id, started_at: partner.started_at, status: 'succeeded', error: null,
    rows_read: 0, rows_rejected: 0, rows_duplicate: 0,
    rows_inserted: 0, rows_updated: 0, rows_unchanged: 0, rows_deactivated: 0,
  };
  const rejects: Reject[] = [];
  const maxRejectRatio = options.maxRejectRatio ?? 0.2;

  try {
    const rows = options.adapter(options.content);
    const bySku = new Map<string, HashedProduct>();
    // SKUs of rejected rows. Such a product is in the feed, just not usable this time, so it
    // keeps its last good version instead of being deactivated as "missing".
    const rejectedSkus: string[] = [];
    for (const row of rows) {
      const parsed = Product.safeParse(row.candidate);
      if (row.error || !parsed.success) {
        const issue = parsed.error?.issues[0];
        const reason = row.error ?? `${issue?.path.join('.') ?? 'row'}: ${issue?.message ?? 'invalid'}`;
        rejects.push({ line_number: row.line, reason, raw_row: row.raw });
        const sku = (row.candidate as { partner_sku?: unknown } | undefined)?.partner_sku;
        if (typeof sku === 'string') rejectedSkus.push(sku.trim());
        continue;
      }
      if (bySku.has(parsed.data.partner_sku)) run.rows_duplicate++;
      // Map.set replaces the earlier value: the last occurrence in the file wins.
      bySku.set(parsed.data.partner_sku, { ...parsed.data, content_hash: contentHash(parsed.data) });
    }
    run.rows_read = rows.length;
    run.rows_rejected = rejects.length;

    if (bySku.size === 0) {
      // An empty or wholly invalid file must not deactivate the partner's whole catalogue.
      run.status = 'aborted';
      run.error = 'feed has no valid rows; products left untouched';
    } else if (rejects.length / rows.length > maxRejectRatio) {
      run.status = 'aborted';
      run.error = `${rejects.length} of ${rows.length} rows rejected, over the ${Math.round(maxRejectRatio * 100)}% limit; products left untouched`;
    } else {
      Object.assign(run, await writeProducts(db, partner.id, [...bySku.values()], [...bySku.keys(), ...rejectedSkus]));
    }
  } catch (error) {
    run.status = 'failed';
    run.error = message(error);
  }

  // The log is written only after the data transaction has ended, in its own statement.
  // If it fails, the product changes stay committed and the caller is told.
  try {
    await (options.writeLog ?? writeRunLog)(db, run, rejects);
    return { run, logError: null };
  } catch (error) {
    return { run, logError: message(error) };
  }
}
