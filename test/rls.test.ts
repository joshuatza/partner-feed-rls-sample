import { randomUUID } from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { connect, createPartner, deletePartner, env, type Partner } from './helpers.ts';

const PERMISSION_DENIED = '42501'; // Postgres: insufficient_privilege (missing grant or RLS violation)
const options = { auth: { persistSession: false, autoRefreshToken: false } };

/** A client exactly as an app would create it: publishable key, no session yet. */
const publicClient = () => createClient(env('SUPABASE_URL'), env('SUPABASE_PUBLISHABLE_KEY'), options);

/** Test setup only: creates and removes the two users. Never used for a query under test. */
const admin = createClient(env('SUPABASE_URL'), env('SUPABASE_SECRET_KEY'), options);

interface User {
  id: string;
  client: SupabaseClient;
}

async function createSignedInUser(): Promise<User> {
  const email = `${randomUUID()}@example.test`;
  const password = randomUUID();
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error) throw created.error;
  const client = publicClient();
  const signedIn = await client.auth.signInWithPassword({ email, password });
  if (signedIn.error) throw signedIn.error;
  return { id: created.data.user.id, client };
}

let db: Client;
let partner: Partner;
let a: User;
let b: User;
let active1: string;
let active2: string;
let inactive: string;

const savedBy = async (user: User) => {
  const { rows } = await db.query<{ product_id: string }>(
    'select product_id from saved_items where user_id = $1 order by product_id',
    [user.id],
  );
  return rows.map((row) => row.product_id);
};

beforeAll(async () => {
  db = await connect();
  partner = await createPartner(db);
  [a, b] = await Promise.all([createSignedInUser(), createSignedInUser()]);
  const { rows } = await db.query<{ id: string }>(
    `insert into products (partner_id, partner_sku, title, price_minor, currency, url, content_hash, is_active)
     values ($1, 'ACTIVE-1', 'Active one', 100, 'EUR', 'https://rls-test.example/1', 'h1', true),
            ($1, 'ACTIVE-2', 'Active two', 200, 'EUR', 'https://rls-test.example/2', 'h2', true),
            ($1, 'INACTIVE', 'Inactive', 300, 'EUR', 'https://rls-test.example/3', 'h3', false)
     returning id`,
    [partner.id],
  );
  [active1, active2, inactive] = rows.map((row) => row.id) as [string, string, string];
  // Rows that exist, so "the client reads nothing" below is not vacuous.
  await db.query(
    `with run as (
       insert into feed_runs (partner_id, started_at, finished_at, status, rows_read, rows_rejected,
         rows_duplicate, rows_inserted, rows_updated, rows_unchanged, rows_deactivated)
       values ($1, now(), now(), 'succeeded', 4, 1, 0, 3, 0, 0, 0) returning id)
     insert into feed_rejects (run_id, line_number, reason, raw_row) select id, 1, 'test', 'raw' from run`,
    [partner.id],
  );
});

// Known starting point before every test, so order does not matter: A and B each saved ACTIVE-1.
beforeEach(async () => {
  await db.query('delete from saved_items where user_id = any ($1::uuid[])', [[a.id, b.id]]);
  await db.query('insert into saved_items (user_id, product_id) values ($1, $3), ($2, $3)', [a.id, b.id, active1]);
});

afterAll(async () => {
  await deletePartner(db, partner);
  for (const user of [a, b]) {
    const { error } = await admin.auth.admin.deleteUser(user.id);
    if (error) throw error;
  }
  await db.end();
});

test("user A cannot read user B's saved items", async () => {
  const all = await a.client.from('saved_items').select('user_id, product_id');
  expect(all.error).toBeNull();
  expect(all.data).toEqual([{ user_id: a.id, product_id: active1 }]);

  const askedDirectly = await a.client.from('saved_items').select('*').eq('user_id', b.id);
  expect(askedDirectly.data).toEqual([]);
});

test("user A cannot insert a saved item with B's user_id", async () => {
  const forged = await a.client.from('saved_items').insert({ user_id: b.id, product_id: active2 });
  expect(forged.error?.code).toBe(PERMISSION_DENIED);
  expect(await savedBy(b)).toEqual([active1]);

  // Control: the same insert for A's own account is allowed, and user_id defaults to the caller.
  const own = await a.client.from('saved_items').insert({ product_id: active2 }).select('user_id');
  expect(own.error).toBeNull();
  expect(own.data).toEqual([{ user_id: a.id }]);
});

// Proves the behaviour, not the delete policy on its own: Postgres also applies the select
// policy to any delete that has a filter, so B's rows are hidden from A's delete either way.
test("user A cannot delete B's saved items", async () => {
  const targeted = await a.client.from('saved_items').delete().eq('user_id', b.id).select();
  expect(targeted.error).toBeNull();
  expect(targeted.data).toEqual([]);

  // A delete that matches both users' rows removes only A's.
  const broad = await a.client.from('saved_items').delete().eq('product_id', active1).select('user_id');
  expect(broad.data).toEqual([{ user_id: a.id }]);
  expect(await savedBy(b)).toEqual([active1]);
});

test.each(['saved_items', 'products'])('an anonymous client reads nothing from %s', async (table) => {
  const { data, error } = await publicClient().from(table).select('*');
  expect(error?.code).toBe(PERMISSION_DENIED);
  expect(data).toBeNull();
});

test('a signed-in client reads active products only', async () => {
  const { data, error } = await a.client.from('products').select('id').in('id', [active1, active2, inactive]);
  expect(error).toBeNull();
  expect(data?.map((row) => row.id as string).sort()).toEqual([active1, active2].sort());
});

test('a signed-in client cannot insert, update or delete products', async () => {
  const snapshot = () => db.query('select * from products where partner_id = $1 order by partner_sku', [partner.id]).then((r) => r.rows as unknown[]);
  const before = await snapshot();

  const inserted = await a.client.from('products').insert({
    partner_id: partner.id, partner_sku: 'FORGED', title: 'Forged', price_minor: 1, currency: 'EUR',
    url: 'https://rls-test.example/forged', content_hash: 'x',
  });
  const updated = await a.client.from('products').update({ price_minor: 1 }).eq('id', active1);
  const deleted = await a.client.from('products').delete().eq('id', active1);

  for (const result of [inserted, updated, deleted]) expect(result.error?.code).toBe(PERMISSION_DENIED);
  expect(await snapshot()).toEqual(before);
});

test.each(['partners', 'feed_runs', 'feed_rejects', 'partner_freshness'])(
  'a signed-in client cannot read %s',
  async (relation) => {
    const { data, error } = await a.client.from(relation).select('*');
    expect(error?.code).toBe(PERMISSION_DENIED);
    expect(data).toBeNull();
  },
);

test("saved_items_with_product returns only the caller's rows", async () => {
  await db.query('insert into saved_items (user_id, product_id) values ($1, $2)', [b.id, active2]);

  const forA = await a.client.from('saved_items_with_product').select('user_id, product_id, title');
  const forB = await b.client.from('saved_items_with_product').select('user_id, title').order('title');

  expect(forA.data).toEqual([{ user_id: a.id, product_id: active1, title: 'Active one' }]);
  expect(forB.data).toEqual([
    { user_id: b.id, title: 'Active one' },
    { user_id: b.id, title: 'Active two' },
  ]);
});

test('every table in public has RLS enabled', async () => {
  const { rows } = await db.query<{ table_name: string; rls: boolean }>(
    `select c.relname as table_name, c.relrowsecurity as rls
     from pg_class c
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')`,
  );
  expect(rows.length).toBeGreaterThanOrEqual(5); // the catalog query found the tables
  expect(rows.filter((row) => !row.rls).map((row) => row.table_name)).toEqual([]);
});
