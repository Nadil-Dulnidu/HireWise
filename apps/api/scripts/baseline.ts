import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Client } from 'pg';
import { config } from '../src/config.js';

function prisma(...args: string[]) {
  const result = spawnSync(process.execPath, [resolve('node_modules/prisma/build/index.js'), ...args], {
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`Prisma ${args.slice(0, 2).join(' ')} exited with status ${result.status}.`);
}

const url = process.env.DATABASE_DIRECT_URL ?? config.databaseUrl;
if (!url) throw new Error('DATABASE_URL or DATABASE_DIRECT_URL is required.');
const database = new Client({ connectionString: url, connectionTimeoutMillis: 10000 });
try {
  await database.connect();
  const found = await database.query<{ history: string | null; ef: string | null; count: number }>(`SELECT
    to_regclass('public._prisma_migrations')::text AS history,
    to_regclass('public."__EFMigrationsHistory"')::text AS ef,
    (SELECT count(*)::integer FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations') AS count`);
  const { history, ef, count } = found.rows[0];
  const baseline = history
    ? await database.query(
        'SELECT 1 FROM public._prisma_migrations WHERE migration_name = $1 AND finished_at IS NOT NULL AND rolled_back_at IS NULL',
        ['0_init'],
      )
    : null;
  if (count && !baseline?.rowCount) {
    if (!ef)
      throw new Error(
        'Existing tables found without EF migration history. Compare this database to the final EF schema before baselining.',
      );
    const checked = await database.query(
      'SELECT 1 FROM public."__EFMigrationsHistory" WHERE "MigrationId" = $1',
      ['20260928072912_RemoveAgentConfigs'],
    );
    if (!checked.rowCount)
      throw new Error('Apply the final EF Core migration before baselining this database.');
    prisma(
      'migrate',
      'diff',
      '--from-config-datasource',
      '--to-schema',
      'prisma/schema.prisma',
      '--exit-code',
    );
    prisma('migrate', 'resolve', '--applied', '0_init');
  }
  prisma('migrate', 'deploy');
} finally {
  await database.end();
}
