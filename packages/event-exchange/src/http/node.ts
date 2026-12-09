import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { Result, ResultAsync, err, ok } from 'neverthrow';
import type { FailureReporter, ReportedFailure } from '../ports.js';
import type { ErrorBody } from './routes.js';
import type { RequestHandler } from './server.js';

type NodeRequest = IncomingMessage & { originalUrl?: string };

/**
 * Why a request that Node accepted cannot become a `Request`. It is the caller's mistake,
 * not the application's: it is refused with its reason and never reported.
 */
type MalformedRequest =
  | { readonly kind: 'invalid-host' }
  | { readonly kind: 'invalid-target' }
  | { readonly kind: 'unsupported-method'; readonly method: string };

/**
 * Something failed that no request is known to cause: building the `Request` from a URL
 * and headers Node already accepted, the handler throwing or rejecting instead of
 * answering, or its answer not being written. A defect: answered with a 500 while the
 * headers are not yet sent, and reported as `request-failed`.
 */
type InternalFailure = {
  readonly kind: 'request-not-built' | 'handler-failed';
  readonly cause: unknown;
};

/**
 * Why the `Request` could not be built, without what was thrown: `Headers` quotes the name or
 * the value it refuses in its message, and a header can carry a credential or personal data.
 * The error's name is kept, which says which check refused it.
 */
function withholdHeaders(cause: unknown): InternalFailure {
  const name = cause instanceof Error ? cause.name : typeof cause;
  const withheld = new Error(
    `the Request could not be built from what Node accepted (${name}); its message is withheld because it can quote a header`,
  );
  return { kind: 'request-not-built', cause: withheld };
}

/** The methods a `Request` cannot carry: the Fetch standard forbids them. */
const FORBIDDEN_METHODS: ReadonlySet<string> = new Set(['CONNECT', 'TRACE', 'TRACK']);

function errorBody(code: string, message: string): string {
  const body: ErrorBody = { error: { code, message } };
  return JSON.stringify(body);
}

function refusalOf(malformed: MalformedRequest): {
  readonly status: number;
  readonly body: string;
} {
  switch (malformed.kind) {
    case 'invalid-host':
      return {
        status: 400,
        body: errorBody('malformed-request', 'the Host header is not a valid host'),
      };
    case 'invalid-target':
      return {
        status: 400,
        body: errorBody('malformed-request', 'the request target is not a valid URL'),
      };
    case 'unsupported-method':
      return {
        status: 405,
        body: errorBody('method-not-allowed', `${malformed.method} is not allowed here`),
      };
  }
}

const parseOrigin = Result.fromThrowable(
  (host: string) => new URL(`http://${host}`),
  (): MalformedRequest => ({ kind: 'invalid-host' }),
);

const parseTarget = Result.fromThrowable(
  (target: string, origin: URL) => new URL(target, origin),
  (): MalformedRequest => ({ kind: 'invalid-target' }),
);

const buildRequest = Result.fromThrowable((url: URL, request: NodeRequest, method: string) => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.set(name, value);
  }
  const hasBody = method !== 'GET' && method !== 'HEAD';
  return new Request(url, {
    method,
    headers,
    ...(hasBody ? { body: Readable.toWeb(request) as ReadableStream, duplex: 'half' } : {}),
  } as RequestInit);
}, withholdHeaders);

/** The URL the request names, or why it names none. */
function urlOf(request: NodeRequest, method: string): Result<URL, MalformedRequest> {
  if (FORBIDDEN_METHODS.has(method.toUpperCase()))
    return err({ kind: 'unsupported-method', method });
  return parseOrigin(request.headers.host ?? 'localhost').andThen((origin) =>
    parseTarget(request.originalUrl ?? request.url ?? '/', origin),
  );
}

function writeRefusal(response: ServerResponse, status: number, body: string): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.end(body);
}

const writeToNode = Result.fromThrowable(
  (response: ServerResponse, webResponse: Response, body: ArrayBuffer) => {
    response.statusCode = webResponse.status;
    webResponse.headers.forEach((value, name) => response.setHeader(name, value));
    response.end(Buffer.from(body));
  },
  (cause): InternalFailure => ({ kind: 'handler-failed', cause }),
);

/** Writes the handler's answer; reading its body or writing its headers can still fail. */
function writeAnswer(
  response: ServerResponse,
  webResponse: Response,
): ResultAsync<void, InternalFailure> {
  return ResultAsync.fromPromise(webResponse.arrayBuffer(), (cause): InternalFailure => ({
    kind: 'handler-failed',
    cause,
  })).andThen((body) => writeToNode(response, webResponse, body));
}

/**
 * What the 500 says, always the same: what failed is the application's defect, and its
 * message can name internals the caller has no business reading. It goes to the reporter.
 */
const INTERNAL_ERROR_BODY = errorBody('internal-error', 'the request could not be answered');

const writeFailureToNode = Result.fromThrowable(
  (response: ServerResponse) => {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    writeRefusal(response, 500, INTERNAL_ERROR_BODY);
  },
  () => 'the connection could not be answered' as const,
);

/** Answers a failure with a 500, or closes the connection; nothing escapes it. */
function writeFailure(response: ServerResponse): void {
  writeFailureToNode(response).orElse(function closeConnection() {
    response.destroy();
    return ok(undefined);
  });
}

/**
 * Where a failure goes when the application hands in no reporter, or its reporter fails:
 * the process's standard error, which every host keeps. A failure nobody recovers from is
 * reported whether or not anyone opted in.
 */
function reportToStandardError(failure: ReportedFailure, reporterFailure?: unknown): void {
  if (reporterFailure === undefined) console.error('event-exchange:', failure);
  else console.error('event-exchange: the failure reporter failed on', failure, reporterFailure);
}

const standardErrorReporter: FailureReporter = { report: reportToStandardError };

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/** The reporter threw, or the promise it returned rejected. */
type ReporterFailure = { readonly kind: 'reporter-failed'; readonly cause: unknown };

function reporterFailed(cause: unknown): ReporterFailure {
  return { kind: 'reporter-failed', cause };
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
    reportToStandardError(failure, called.error.cause);
    return;
  }
  if (!isPromiseLike(called.value)) return;
  void ResultAsync.fromPromise(Promise.resolve(called.value), reporterFailed).orElse(
    function reporterRejected(rejected) {
      reportToStandardError(failure, rejected.cause);
      return ok(undefined);
    },
  );
}

/**
 * Hands the failure to the reporter. A reporter that throws, or returns a promise that
 * rejects, does not bring the process down: what it failed on goes to standard error. Not
 * even standard error failing escapes it.
 */
const reportSafely = Result.fromThrowable(handOver, reporterFailed);

/** What is reported: where the request was going and why it failed, never its body. */
function requestFailed(
  method: string,
  url: URL,
  failure: InternalFailure,
  headersSent: boolean,
): ReportedFailure {
  return {
    kind: 'request-failed',
    reason: failure.kind,
    method,
    path: url.pathname,
    headersSent,
    cause: failure.cause,
  };
}

/**
 * Adapts the request handler to Node's `http` and to Express, which hand in
 * `IncomingMessage` and `ServerResponse` rather than a `Request`. Express strips the
 * mount path from `url` and keeps it in `originalUrl`, so the handler sees the whole path.
 *
 * Nothing a caller sends makes it throw: a request that cannot be read as one is refused
 * with its reason and not reported, because it is the caller's mistake. Anything else that
 * fails — the `Request` not being built, the handler throwing or rejecting, its answer not
 * being written — is answered with a 500 whose body says only `internal-error`, or the
 * connection is closed when the headers had already gone, and it is reported once, as
 * `request-failed`, to `reporter`. `createEventExchange` hands in its own; called on its own,
 * without one, the failure goes to standard error.
 */
export function toNodeListener(
  handler: RequestHandler,
  reporter: FailureReporter = standardErrorReporter,
): (request: NodeRequest, response: ServerResponse) => void {
  const callHandler = ResultAsync.fromThrowable(handler, (cause): InternalFailure => ({
    kind: 'handler-failed',
    cause,
  }));

  return function eventExchangeNodeListener(request, response) {
    const method = request.method ?? 'GET';
    const url = urlOf(request, method);
    if (url.isErr()) {
      const { status, body } = refusalOf(url.error);
      writeRefusal(response, status, body);
      return;
    }
    const target = url.value;
    void buildRequest(target, request, method)
      .asyncAndThen(callHandler)
      .andThen((webResponse) => writeAnswer(response, webResponse))
      .match(
        () => undefined,
        function answerAndReport(failure) {
          const headersSent = response.headersSent;
          writeFailure(response);
          // Whatever happens while reporting, it has already been answered and is dropped.
          void reportSafely(reporter, requestFailed(method, target, failure, headersSent));
        },
      );
  };
}
