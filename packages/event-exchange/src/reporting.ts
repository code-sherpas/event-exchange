import { Result, ResultAsync, ok } from 'neverthrow';
import type { FailureReporter, ReportedFailure } from './ports.js';

/*
 * The one way the library hands a failure to the application's reporter. Lint refuses a
 * call to `report` anywhere else, so no place can forget what this does.
 *
 * The reporter is the application's code — its error tracking — and it can fail: throw,
 * or, being `async`, return a promise that rejects. Whatever was reporting must go on as
 * if it had reported: a runner keeps delivering and processing, a request is still
 * answered. What could not be reported is not lost either: it goes to the process's
 * standard error, which every host keeps, together with why the reporter failed.
 */

/** The reporter threw, or the promise it returned rejected. */
type ReporterFailure = { readonly kind: 'reporter-failed'; readonly cause: unknown };

function reporterFailed(cause: unknown): ReporterFailure {
  return { kind: 'reporter-failed', cause };
}

/**
 * Writes to standard error what could not be reported: on its own when there is no
 * reporter to hand it to, or with why the reporter failed on it.
 */
export function reportToStandardError(failure: ReportedFailure, reporterFailure?: unknown): void {
  if (reporterFailure === undefined) console.error('event-exchange:', failure);
  else console.error('event-exchange: the failure reporter failed on', failure, reporterFailure);
}

/** The same, as a result: a standard error that cannot be written to fails nothing else. */
const writeToStandardError = Result.fromThrowable(reportToStandardError, reporterFailed);

/** For a component used without the application's reporter: everything goes to standard error. */
export const standardErrorReporter: FailureReporter = { report: reportToStandardError };

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

const callReporter = Result.fromThrowable(
  (reporter: FailureReporter, failure: ReportedFailure): unknown =>
    // `report` is declared to return nothing, but an `async` one returns a promise.
    (reporter.report as (failure: ReportedFailure) => unknown)(failure),
  reporterFailed,
);

function handOver(reporter: FailureReporter, failure: ReportedFailure): void {
  const called = callReporter(reporter, failure);
  if (called.isErr()) {
    void writeToStandardError(failure, called.error.cause);
    return;
  }
  if (!isPromiseLike(called.value)) return;
  // Not awaited: nothing the library does waits for error tracking.
  void ResultAsync.fromPromise(Promise.resolve(called.value), reporterFailed).orElse(
    function reporterRejected(rejected) {
      void writeToStandardError(failure, rejected.cause);
      return ok(undefined);
    },
  );
}

const handOverSafely = Result.fromThrowable(handOver, reporterFailed);

/**
 * Hands the failure to the reporter, and never fails: a reporter that throws, or returns a
 * promise that rejects, sends the failure and why it could not be reported to standard
 * error, and the caller goes on. Not even standard error failing escapes it.
 */
export function report(reporter: FailureReporter, failure: ReportedFailure): void {
  // Whatever happens here, the caller has nothing left to do about it.
  void handOverSafely(reporter, failure);
}
