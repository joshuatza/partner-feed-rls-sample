import { randomUUID } from 'node:crypto';
import pg from 'pg';

export function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** Privileged connection used to arrange and inspect state. Never used to act as a user. */
export async function connect(): Promise<pg.Client> {
  const db = new pg.Client({ connectionString: env('DATABASE_URL') });
  await db.connect();
  return db;
}

export interface Partner {
  id: string;
  slug: string;
}

/**
 * Tests never touch shared rows. Each one works inside its own throwaway partner, and
 * deleting that partner cascades to its products, runs, rejects and saved items.
 */
export async function createPartner(db: pg.Client, expectedInterval = '1 day'): Promise<Partner> {
  const slug = `test-${randomUUID()}`;
  const { rows } = await db.query<Partner>(
    'insert into partners (slug, name, expected_interval) values ($1, $1, $2::interval) returning id, slug',
    [slug, expectedInterval],
  );
  if (!rows[0]) throw new Error('partner was not created');
  return rows[0];
}

export async function deletePartner(db: pg.Client, partner: Partner): Promise<void> {
  await db.query('delete from partners where id = $1', [partner.id]);
}
