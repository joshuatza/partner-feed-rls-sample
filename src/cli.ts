import pg from 'pg';
import { ingestCommand, statusCommand, type Command } from './commands.ts';
import { stackEnv } from './env.ts';

const commands: Record<string, Command> = { ingest: ingestCommand, status: statusCommand };

async function main([name = '', ...args]: string[]): Promise<number> {
  const command = commands[name];
  if (!command) {
    console.error('usage: cli.ts <ingest|status> [args]');
    return 2;
  }
  const ratio = process.env.MAX_REJECT_RATIO;
  // Server-side Postgres connection as the table owner. No API key is involved in ingestion.
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL ?? stackEnv().DATABASE_URL });
  await db.connect();
  try {
    return await command(args, { db, maxRejectRatio: ratio ? Number(ratio) : undefined });
  } finally {
    await db.end();
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  },
);
