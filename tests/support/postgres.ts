import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { PostgresDatabase } from '../../packages/event-exchange-postgres/src/database.js';

/*
 * A database of its own for each test, created in the Postgres that
 * scripts/with-test-postgres.sh starts, with the library's migration applied exactly as
 * an application would apply it. `pg` stands in for the application's own client.
 */

const MIGRATION = readFileSync(
  new URL(
    '../../packages/event-exchange-postgres/migrations/0001_event_exchange.sql',
    import.meta.url,
  ),
  'utf8',
);

export interface TestDatabase {
  readonly name: string;
  readonly url: string;
  readonly pool: pg.Pool;
  readonly database: PostgresDatabase<pg.PoolClient>;
  drop(): Promise<void>;
}

function serverUrl(): string {
  const url = process.env['EVENT_EXCHANGE_TEST_DATABASE_URL'];
  if (url === undefined || url === '')
    throw new Error(
      'EVENT_EXCHANGE_TEST_DATABASE_URL is not set: run through scripts/with-test-postgres.sh',
    );
  return url;
}

/** The application's transaction, as `pg` opens one. */
export function pgDatabase(pool: pg.Pool): PostgresDatabase<pg.PoolClient> {
  return {
    async transaction(work) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const result = await work(client);
        await client.query('commit');
        return result;
      } catch (error) {
        await client.query('rollback');
        throw error;
      } finally {
        client.release();
      }
    },
    within: (client) => ({
      query: async (text, values) => (await client.query(text, [...values])).rows,
    }),
    pool: { query: async (text, values) => (await pool.query(text, [...values])).rows },
  };
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const name = `event_exchange_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: serverUrl() });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const url = new URL(serverUrl());
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString(), max: 10 });
  await pool.query(MIGRATION);
  return {
    name,
    url: url.toString(),
    pool,
    database: pgDatabase(pool),
    async drop() {
      await pool.end();
      const cleanup = new pg.Client({ connectionString: serverUrl() });
      await cleanup.connect();
      await cleanup.query(`drop database if exists ${name} with (force)`);
      await cleanup.end();
    },
  };
}
