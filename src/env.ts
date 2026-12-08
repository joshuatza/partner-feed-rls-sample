import { execFileSync } from 'node:child_process';

const NAMES = ['DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY', 'SUPABASE_SECRET_KEY'] as const;
export type StackEnv = Record<(typeof NAMES)[number], string>;

/**
 * Connection settings for the local stack. Variables already set in the environment win;
 * otherwise the values are read from the Supabase CLI at run time, so no key is ever
 * written to the repository or to a file.
 */
export function stackEnv(): StackEnv {
  const fromEnv = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
  if (NAMES.every((name) => fromEnv[name])) return fromEnv as StackEnv;
  let status: Record<string, string | undefined>;
  try {
    const stdout = execFileSync('supabase', ['status', '--output', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    status = JSON.parse(stdout) as Record<string, string | undefined>;
  } catch {
    throw new Error('Local Supabase stack is not reachable. Start it with "npm run db:start", or set DATABASE_URL.');
  }
  const fromCli = { DATABASE_URL: status.DB_URL, SUPABASE_URL: status.API_URL, SUPABASE_PUBLISHABLE_KEY: status.PUBLISHABLE_KEY, SUPABASE_SECRET_KEY: status.SECRET_KEY };
  for (const name of NAMES) {
    const value = fromEnv[name] ?? fromCli[name];
    if (!value) throw new Error(`"supabase status" did not report ${name}`);
    fromEnv[name] = value;
  }
  return fromEnv as StackEnv;
}
