import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';
import { getPool, closePool } from './pool';

export async function runMigrations(targetPool: Pool = getPool()): Promise<void> {
  const schemaPath = path.join(process.cwd(), 'src', 'core', 'db', 'schema.sql');
  const sql = await readFile(schemaPath, 'utf8');
  await targetPool.query(sql);
}

const isMain =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith(path.join('db', 'migrate.ts'));

if (isMain) {
  runMigrations()
    .then(() => {
      console.log('Migrations applied successfully.');
    })
    .catch((err) => {
      console.error('Migration failed:', err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    })
    .finally(() => closePool());
}
