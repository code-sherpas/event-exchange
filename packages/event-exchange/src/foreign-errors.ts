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
 * `AggregateError`, of the errors it gathers. Never a message: the first lines of a stack,
 * `Name: message` and whatever lines a message that spans several adds, are dropped by count
 * before any frame is read, and of each frame only a function name that reads as one and a
 * location that reads as a file's are kept. Plain data, ready to serialize.
 */
export interface RedactedError extends ErrorSummary {
  /**
   * The frames of its stack, `at fn (file:///app/x.js:12:5)` or `at file:///app/x.js:12:5`:
   * empty when it has none. A name or a location that does not read as one is `<redacted>`.
   */
  readonly frames: readonly string[];
  /** The same, of its `cause`, when it has one. */
  readonly cause?: RedactedError;
  /** The same, of the first {@link MAX_GATHERED_ERRORS} errors an `AggregateError` gathers. */
  readonly errors?: readonly RedactedError[];
  /** How many gathered errors `errors` leaves out, when it leaves any. */
  readonly omittedErrors?: number;
}

/** The most errors of an `AggregateError` kept, at each level, so the output stays bounded. */
export const MAX_GATHERED_ERRORS = 20;

/** How deep the causes and the gathered errors are followed: a chain longer than this is cut. */
const MAX_DEPTH = 8;

/** A frame line, as V8 writes it: `at `, an optional function name, then where. */
const FRAME_LINE = /^\s*at (?:(.*?) \((.*)\)|(.*))$/;

/** A function name as code writes one: `fn`, `Class.method`, `async fn`, `new Class`, `fn [as alias]`. */
const FUNCTION_NAME =
  /^(?:async |new )?[A-Za-z_$][\w$]*(?:\.(?:<anonymous>|[A-Za-z_$][\w$]*))*(?: \[as [A-Za-z_$][\w$]*\])?$/;

/** A location in a file or a built-in module, with its line and column: no query, no `data:`. */
const LOCATION =
  /^(?:(?:file|node):\/{0,3}|\/|[A-Za-z]:\\)[\w./\\@+-]*(?::\d+:\d+)?$|^(?:native|<anonymous>|index \d+)$/;

const REDACTED = '<redacted>';

function redactFrame(line: string): string | undefined {
  const parts = FRAME_LINE.exec(line);
  if (parts === null) return undefined;
  const [, name, within, bare] = parts;
  const where = within ?? bare ?? '';
  const location = LOCATION.test(where) ? where : REDACTED;
  if (name === undefined) return `at ${location}`;
  return `at ${FUNCTION_NAME.test(name) ? name : REDACTED} (${location})`;
}

/** How many lines the stack's header takes: `Name: message`, with every line of the message. */
function headerLines(error: object): number {
  const { name, message } = error as { name?: unknown; message?: unknown };
  const header = `${typeof name === 'string' ? name : ''}: ${typeof message === 'string' ? message : ''}`;
  return header.split('\n').length;
}

function framesOf(error: unknown): readonly string[] {
  if (typeof error !== 'object' || error === null) return [];
  const stack: unknown = (error as { stack?: unknown }).stack;
  if (typeof stack !== 'string') return [];
  const lines = stack.split('\n');
  // The header goes by count, whatever its lines look like: one can have the shape of a frame.
  return lines.slice(headerLines(error)).flatMap(function frameOrNothing(line) {
    return redactFrame(line) ?? [];
  });
}

const UNREADABLE_ERROR: RedactedError = { className: 'unreadable', frames: [] };

function redactWithin(error: unknown, depth: number, seen: Set<unknown>): RedactedError {
  const summary = summarizeError(error);
  const frames = framesOf(error);
  if (typeof error !== 'object' || error === null || depth >= MAX_DEPTH || seen.has(error))
    return { ...summary, frames };
  seen.add(error);
  const { cause } = error as { cause?: unknown };
  const gathered: unknown = error instanceof AggregateError ? error.errors : undefined;
  const all: readonly unknown[] = Array.isArray(gathered) ? gathered : [];
  const kept = all.slice(0, MAX_GATHERED_ERRORS);
  return {
    ...summary,
    frames,
    ...(cause === undefined ? {} : { cause: redactSafely(cause, depth + 1, seen) }),
    ...(gathered === undefined
      ? {}
      : {
          errors: kept.map(function redactGathered(each) {
            return redactSafely(each, depth + 1, seen);
          }),
        }),
    ...(all.length > kept.length ? { omittedErrors: all.length - kept.length } : {}),
  };
}

const redactReadable = Result.fromThrowable(redactWithin, () => UNREADABLE_ERROR);

/** The same, never throwing: what cannot be read — a getter, a proxy — is `unreadable`. */
function redactSafely(error: unknown, depth: number, seen: Set<unknown>): RedactedError {
  return redactReadable(error, depth, seen).unwrapOr(UNREADABLE_ERROR);
}

/**
 * What an application's reporter sends to error tracking of the `origin` it is handed: the
 * class, the code and the stack frames of the error and of every error it wraps, never what
 * any of them says. It never throws.
 */
export function redactError(error: unknown): RedactedError {
  return redactSafely(error, 0, new Set());
}
