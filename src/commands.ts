import { readFile } from 'node:fs/promises';
import type { Client } from 'pg';
import { adapters as partnerAdapters, type Adapter } from './adapters.ts';
import { ingest, type LogWriter } from './ingest.ts';

export interface Deps {
  db: Client;
  print?: (line: string) => void;
  adapters?: Record<string, Adapter>;
  writeLog?: LogWriter;
  maxRejectRatio?: number;
}

/** Each command returns the process exit code. */
export type Command = (args: string[], deps: Deps) => Promise<number>;

export const ingestCommand: Command = async (args, deps) => {
  const print = deps.print ?? console.log;
  const adapters = deps.adapters ?? partnerAdapters;
  const [slug, file] = args;
  const adapter = slug ? adapters[slug] : undefined;
  if (!slug || !file || !adapter) {
    print(`usage: npm run ingest -- <partner-slug> <file>   partners: ${Object.keys(adapters).join(', ')}`);
    return 2;
  }
  const { run, logError } = await ingest(deps.db, {
    partnerSlug: slug,
    adapter,
    content: await readFile(file, 'utf8'),
    maxRejectRatio: deps.maxRejectRatio,
    writeLog: deps.writeLog,
  });
  print(
    `${slug}: ${run.status} | read ${run.rows_read}, rejected ${run.rows_rejected}, duplicate ${run.rows_duplicate}` +
      ` | inserted ${run.rows_inserted}, updated ${run.rows_updated}, unchanged ${run.rows_unchanged}, deactivated ${run.rows_deactivated}`,
  );
  if (run.error) print(`error: ${run.error}`);
  if (logError) {
    print(`RUN LOG NOT WRITTEN: ${logError}`);
    print('Product changes from this run are committed, but feed_runs has no record of it, so the partner will show as stale.');
  }
  return run.status === 'succeeded' && !logError ? 0 : 1;
};

interface Freshness {
  slug: string;
  last_success_at: Date | null;
  age: string | null;
  is_stale: boolean;
}

/** Prints freshness for the named partners (all partners if none are named). Exit 1 if any is stale. */
export const statusCommand: Command = async (slugs, deps) => {
  const print = deps.print ?? console.log;
  const { rows } = await deps.db.query<Freshness>(
    `select slug, last_success_at, date_trunc('second', age)::text as age, is_stale
     from partner_freshness
     where cardinality($1::text[]) = 0 or slug = any ($1::text[])
     order by slug`,
    [slugs],
  );
  if (rows.length === 0) {
    print('no matching partners');
    return 2;
  }
  for (const row of rows) {
    const last = row.last_success_at ? row.last_success_at.toISOString() : 'never';
    print(`${row.slug.padEnd(16)} ${row.is_stale ? 'STALE' : 'fresh'}  last success: ${last}  age: ${row.age ?? '-'}`);
  }
  return rows.some((row) => row.is_stale) ? 1 : 0;
};
