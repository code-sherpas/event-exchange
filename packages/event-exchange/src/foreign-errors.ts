import { Result } from 'neverthrow';

/*
 * An error the library did not make — one the storage returned, one an application's handler
 * threw, anything the application's own code threw into it — is kept and reported by its class
 * and its code, never by its message nor anything else it carries. What a database says can
 * quote a value, and the value can be personal data: Postgres writes it into the message of
 * `invalid input syntax for type uuid: "…"` and into the detail of a uniqueness violation, and
 * an application writes it into what it raises. The class and the code say what failed, enough
 * to tell one failure from another and to look it up, and they quote nothing.
 */

/** What the library keeps and reports of an error it did not make. */
export interface ErrorSummary {
  /**
   * The class of what was thrown or returned: `DatabaseError`, `TypeError`,
   * `PrismaClientKnownRequestError`. For something that is not an object, its type: `string`.
   */
  readonly className: string;
  /**
   * Its `code`, when it is a string that reads as a code: Postgres's SQLSTATE (`23505`),
   * Prisma's (`P2002`), Node's (`ECONNREFUSED`). Anything else in that field — a number
   * included — is left out, because it could be a value.
   */
  readonly code?: string;
}

/**
 * A code is a string, short, and made of letters, digits and `_ . : -`: nothing a value would
 * need. A number is not taken for one, because an id is a number too.
 */
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** A class name, as code writes one. */
const CLASS_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/;

function classNameOf(error: unknown): string {
  if (error === null) return 'null';
  if (typeof error !== 'object' && typeof error !== 'function') return typeof error;
  const itsClass: unknown = (Object.getPrototypeOf(error) as { constructor?: unknown } | null)
    ?.constructor;
  const name = typeof itsClass === 'function' ? (itsClass as { name?: unknown }).name : undefined;
  return typeof name === 'string' && CLASS_NAME.test(name) ? name : 'Object';
}

function codeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' && CODE.test(code) ? code : undefined;
}

function readSummary(error: unknown): ErrorSummary {
  const code = codeOf(error);
  return code === undefined
    ? { className: classNameOf(error) }
    : { className: classNameOf(error), code };
}

/** What is kept of an error that throws when it is read: a getter, a revoked proxy. */
const UNREADABLE: ErrorSummary = { className: 'unreadable' };

const readSafely = Result.fromThrowable(readSummary, () => UNREADABLE);

/**
 * The class and the code of an error the library did not make, without anything it says. It
 * never throws: an error that throws when it is read is `unreadable`.
 */
export function summarizeError(error: unknown): ErrorSummary {
  return readSafely(error).unwrapOr(UNREADABLE);
}

/** `DatabaseError, code 23505`, or `TypeError` when it has no code. */
export function describeError(error: unknown): string {
  const { className, code } = summarizeError(error);
  return code === undefined ? className : `${className}, code ${code}`;
}

/**
 * What error tracking may receive of an error the library did not make — the `origin` of a
 * report: its class and code, the frames of its stack, and the same of its `cause` and, for an
 * `AggregateError`, of each of its `errors`. Never a message: not the error's, not the first
 * line of its stack (`Name: message`), not the lines a message that spans several adds, not
 * those of the errors it wraps. Plain data, ready to serialize.
 */
export interface RedactedError extends ErrorSummary {
  /** The frames of its stack (`at fn (file:line:col)`), without anything else: empty when it has none. */
  readonly frames: readonly string[];
  /** The same, of its `cause`, when it has one. */
  readonly cause?: RedactedError;
  /** The same, of each error an `AggregateError` gathers. */
  readonly errors?: readonly RedactedError[];
}

/**
 * A frame of a V8 stack, as Node writes it: `at`, then where, ending in a position
 * (`file:12:5`, with or without its parentheses), `<anonymous>`, `native` or `index 0`. Every
 * other line can be a message's.
 */
const FRAME = /^\s*at \S.*(?::\d+:\d+\)?|<anonymous>\)?|\(native\)|\(index \d+\))$/;

/** How deep the causes and the gathered errors are followed: a chain longer than this is cut. */
const MAX_DEPTH = 8;

function framesOf(error: unknown): readonly string[] {
  if (typeof error !== 'object' || error === null) return [];
  const stack: unknown = (error as { stack?: unknown }).stack;
  if (typeof stack !== 'string') return [];
  return stack
    .split('\n')
    .filter((line) => FRAME.test(line))
    .map((line) => line.trim());
}

function redactWithin(error: unknown, depth: number, seen: Set<unknown>): RedactedError {
  const summary = summarizeError(error);
  const frames = readFrames(error).unwrapOr([]);
  if (typeof error !== 'object' || error === null || depth >= MAX_DEPTH || seen.has(error))
    return { ...summary, frames };
  seen.add(error);
  const cause = readField(error, 'cause').unwrapOr(undefined);
  const gathered = readField(error, 'errors').unwrapOr(undefined);
  return {
    ...summary,
    frames,
    ...(cause === undefined ? {} : { cause: redactWithin(cause, depth + 1, seen) }),
    ...(error instanceof AggregateError && Array.isArray(gathered)
      ? {
          errors: gathered.map(function redactGathered(each: unknown) {
            return redactWithin(each, depth + 1, seen);
          }),
        }
      : {}),
  };
}

const readFrames = Result.fromThrowable(framesOf, () => 'unreadable' as const);

const readField = Result.fromThrowable(
  (error: object, field: 'cause' | 'errors'): unknown => (error as Record<string, unknown>)[field],
  () => 'unreadable' as const,
);

/**
 * What an application's reporter sends to error tracking of the `origin` it is handed: the
 * class, the code and the stack frames of the error and of every error it wraps, never what
 * any of them says. It never throws.
 */
export function redactError(error: unknown): RedactedError {
  return redactWithin(error, 0, new Set());
}
