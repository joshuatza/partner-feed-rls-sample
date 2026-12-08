import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { adapters } from '../src/adapters.ts';
import { ingestCommand } from '../src/commands.ts';
import { ingest, type IngestOptions } from '../src/ingest.ts';
import { connect, createPartner, deletePartner, type Partner } from './helpers.ts';

const fixturePath = (name: string) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const fixture = (name: string) => readFileSync(fixturePath(name), 'utf8');

interface BetaItem {
  id: string;
  priceCents: number;
  productUrl?: string;
}
const betaItems = () => JSON.parse(fixture('beta-home.json')) as BetaItem[];

let db: Client;
let partner: Partner;

beforeAll(async () => {
  db = await connect();
});
afterAll(() => db.end());
beforeEach(async () => {
  partner = await createPartner(db, '1 hour');
});
afterEach(() => deletePartner(db, partner));

async function run(format: string, content: string, extra: Partial<IngestOptions> = {}) {
  const adapter = adapters[format];
  if (!adapter) throw new Error(`no adapter for ${format}`);
  const { run, logError } = await ingest(db, { partnerSlug: partner.slug, adapter, content, ...extra });
  expect(logError).toBeNull();
  return run;
}

async function products() {
  const { rows } = await db.query<{ partner_sku: string; title: string; price_minor: number; is_active: boolean; updated_at: Date }>(
    'select partner_sku, title, price_minor, is_active, updated_at from products where partner_id = $1 order by partner_sku',
    [partner.id],
  );
  return rows;
}

async function loggedRuns() {
  const { rows } = await db.query<{ status: string; rows_rejected: number }>(
    'select status, rows_rejected from feed_runs where partner_id = $1 order by id',
    [partner.id],
  );
  return rows;
}

async function loggedRejects() {
  const { rows } = await db.query<{ line_number: number; reason: string; raw_row: string }>(
    `select j.line_number, j.reason, j.raw_row from feed_rejects j
     join feed_runs r on r.id = j.run_id where r.partner_id = $1 order by j.line_number`,
    [partner.id],
  );
  return rows;
}

test('running the same file twice: the second run reports 0 inserted and 0 updated, and rewrites no row', async () => {
  const first = await run('alpha-outdoor', fixture('alpha-outdoor.csv'));
  const afterFirst = await products();
  const second = await run('alpha-outdoor', fixture('alpha-outdoor.csv'));

  expect(first).toMatchObject({ status: 'succeeded', rows_read: 8, rows_inserted: 6, rows_updated: 0 });
  expect(second).toMatchObject({ status: 'succeeded', rows_inserted: 0, rows_updated: 0, rows_unchanged: 6, rows_deactivated: 0 });
  expect(await products()).toEqual(afterFirst); // same updated_at on every row
});

test('a changed price updates exactly one row', async () => {
  const items = betaItems();
  await run('beta-home', JSON.stringify(items));
  const before = await products();

  items[2]!.priceCents += 100;
  const second = await run('beta-home', JSON.stringify(items));
  const after = await products();

  expect(second).toMatchObject({ rows_inserted: 0, rows_updated: 1, rows_unchanged: 4 });
  const changed = after.filter((row, i) => row.updated_at.getTime() !== before[i]!.updated_at.getTime());
  expect(changed).toHaveLength(1);
  expect(changed[0]).toMatchObject({ partner_sku: 'BH-202', price_minor: 2099 });
});

test('the duplicated SKU ends as one row holding the last value', async () => {
  const result = await run('alpha-outdoor', fixture('alpha-outdoor.csv'));

  expect(result.rows_duplicate).toBe(1);
  const headlamps = (await products()).filter((row) => row.partner_sku === 'AO-1003');
  expect(headlamps).toHaveLength(1);
  expect(headlamps[0]!.price_minor).toBe(1149); // the later line says 11,49 €, the earlier 12,99 €
});

const withHttpUrl = () => {
  const items = betaItems();
  items[0]!.productUrl = 'http://beta-home.example/items/bh-200';
  return JSON.stringify(items);
};

test.each([
  { name: 'CSV row with no price', format: 'alpha-outdoor', content: fixture('alpha-outdoor.csv'), line: 5, reason: 'price_minor: missing or invalid price', loaded: 6 },
  { name: 'malformed NDJSON line', format: 'gamma-books', content: fixture('gamma-books.ndjson'), line: 5, reason: 'malformed JSON', loaded: 7 },
  { name: 'URL that is not https', format: 'beta-home', content: withHttpUrl(), line: 1, reason: 'url: must be an https URL', loaded: 4 },
])('invalid rows land in feed_rejects with the right reason, and valid rows still load ($name)', async ({ format, content, line, reason, loaded }) => {
  const result = await run(format, content);

  expect(result).toMatchObject({ status: 'succeeded', rows_rejected: 1, rows_inserted: loaded });
  const rejects = await loggedRejects();
  expect(rejects).toHaveLength(1);
  expect(rejects[0]).toMatchObject({ line_number: line, reason });
  expect(content).toContain(rejects[0]!.raw_row); // the offending row is kept verbatim
  expect(await products()).toHaveLength(loaded);
});

test('cleaning: stray whitespace is trimmed and "12,99 €" style prices become integer minor units', async () => {
  await run('alpha-outdoor', fixture('alpha-outdoor.csv'));
  const bySku = new Map((await products()).map((row) => [row.partner_sku, row]));

  expect(bySku.get('AO-1002')).toMatchObject({ title: 'Down Sleeping Bag', price_minor: 12990 });
  expect(bySku.get('AO-1005')?.price_minor).toBe(5950);
  expect(bySku.get('AO-1006')?.price_minor).toBe(900);
});

test('a feed over the reject threshold changes nothing in products', async () => {
  await run('beta-home', fixture('beta-home.json'));
  const before = await products();

  // 2 of 5 rows invalid (40% > 20%); the 3 valid rows carry new prices that must not land.
  const items = betaItems().map((item) => ({ ...item, priceCents: item.priceCents + 1 }));
  delete items[0]!.productUrl;
  delete items[1]!.productUrl;
  const aborted = await run('beta-home', JSON.stringify(items));

  expect(aborted).toMatchObject({ status: 'aborted', rows_rejected: 2, rows_inserted: 0, rows_updated: 0, rows_deactivated: 0 });
  expect(await products()).toEqual(before);
  expect(await loggedRuns()).toEqual([
    { status: 'succeeded', rows_rejected: 0 },
    { status: 'aborted', rows_rejected: 2 },
  ]);
  expect(await loggedRejects()).toHaveLength(2);

  // The threshold is configurable: the same file passes when 40% is allowed. The two products
  // whose rows were rejected keep their last good version; they are not treated as missing.
  const allowed = await run('beta-home', JSON.stringify(items), { maxRejectRatio: 0.4 });
  expect(allowed).toMatchObject({ status: 'succeeded', rows_updated: 3, rows_deactivated: 0 });
});

test('a product missing from a later run is marked inactive, and reactivates when it returns', async () => {
  const items = betaItems();
  await run('beta-home', JSON.stringify(items));

  const without = await run('beta-home', JSON.stringify(items.slice(1)));
  expect(without).toMatchObject({ rows_deactivated: 1, rows_updated: 0, rows_unchanged: 4 });
  const afterRemoval = await products();
  expect(afterRemoval).toHaveLength(5); // marked, not deleted
  expect(afterRemoval.filter((row) => !row.is_active).map((row) => row.partner_sku)).toEqual(['BH-200']);

  const back = await run('beta-home', JSON.stringify(items));
  expect(back).toMatchObject({ rows_inserted: 0, rows_updated: 1, rows_deactivated: 0 });
  expect((await products()).every((row) => row.is_active)).toBe(true);
});

test('a forced log-write failure leaves the product data committed and exits non-zero', async () => {
  const output: string[] = [];
  const deps = { db, adapters: { [partner.slug]: adapters['gamma-books']! }, print: (line: string) => output.push(line) };
  const args = [partner.slug, fixturePath('gamma-books.ndjson')];

  const exitCode = await ingestCommand(args, {
    ...deps,
    writeLog: () => Promise.reject(new Error('forced log failure')),
  });

  expect(exitCode).toBe(1);
  expect(await products()).toHaveLength(7); // the data transaction had already committed
  expect(await loggedRuns()).toEqual([]);
  expect(output.join('\n')).toContain('RUN LOG NOT WRITTEN: forced log failure');

  // Control: the same command with the real log writer exits 0 and records the run.
  expect(await ingestCommand(args, deps)).toBe(0);
  expect(await loggedRuns()).toEqual([{ status: 'succeeded', rows_rejected: 1 }]);
});

test("feeds:status exits 1 when a partner's last success is older than its interval", async () => {
  // Spawns the real CLI, so this asserts the actual process exit code.
  const status = () =>
    spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'status', partner.slug], { encoding: 'utf8' });

  const neverRun = status();
  expect(neverRun.stdout).toContain('never');
  expect(neverRun.status).toBe(1);

  await run('beta-home', fixture('beta-home.json'));
  const fresh = status();
  expect(fresh.stdout).toContain('fresh');
  expect(fresh.status).toBe(0);

  // The partner's interval is 1 hour; move its only success 2 hours into the past.
  await db.query(
    `update feed_runs set started_at = started_at - interval '2 hours', finished_at = finished_at - interval '2 hours'
     where partner_id = $1`,
    [partner.id],
  );
  const stale = status();
  expect(stale.stdout).toContain('STALE');
  expect(stale.status).toBe(1);
});
