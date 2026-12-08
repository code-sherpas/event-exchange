import { ResultAsync } from 'neverthrow';
import type { StoreFailure } from '@code-sherpas/event-exchange';

/** Runs one parameterised statement, `$1`, `$2`…, and returns its rows. */
export interface SqlExecutor {
  query(text: string, values: readonly unknown[]): Promise<readonly Record<string, unknown>[]>;
}

/**
 * What the application hands in: its own way to open a transaction and to run SQL in it
 * or over its pool. With Prisma, `transaction` is `prisma.$transaction`, and the
 * executor of a transaction calls `transaction.$queryRawUnsafe(text, ...values)`.
 */
export interface PostgresDatabase<Transaction> {
  /** Commits when `work` resolves; rolls back when it rejects. */
  transaction<T>(work: (transaction: Transaction) => Promise<T>): Promise<T>;
  /** Runs SQL inside `transaction`. */
  within(transaction: Transaction): SqlExecutor;
  /** Runs SQL outside any transaction. */
  readonly pool: SqlExecutor;
}

export function run(
  executor: SqlExecutor,
  operation: string,
  text: string,
  values: readonly unknown[] = [],
): ResultAsync<readonly Record<string, unknown>[], StoreFailure> {
  return ResultAsync.fromThrowable(
    () => executor.query(text, values),
    (cause): StoreFailure => ({ kind: 'store-failure', operation, cause }),
  )();
}

/** `bigint` columns arrive as a string from `pg` and as a `bigint` from Prisma. */
export function toNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value);
}

export function toDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

export function toOptionalDate(value: unknown): Date | undefined {
  return value === null || value === undefined ? undefined : toDate(value);
}

export function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  // `text[]` can arrive in its literal form, `{a,b}`, from a driver that does not parse it.
  const literal = String(value).replace(/^\{|\}$/g, '');
  return literal === '' ? [] : literal.split(',').map((item) => item.replace(/^"|"$/g, ''));
}
