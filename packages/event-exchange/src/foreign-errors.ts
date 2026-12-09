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
