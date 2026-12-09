import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { Result, ResultAsync, err, ok } from 'neverthrow';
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
 * answering, or its answer not being written. A defect, answered with a 500 while the
 * headers are not yet sent.
 */
type InternalFailure = {
  readonly kind: 'request-not-built' | 'handler-failed';
  readonly cause: unknown;
};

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

const buildRequest = Result.fromThrowable(
  (url: URL, request: NodeRequest, method: string) => {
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
  },
  (cause): InternalFailure => ({ kind: 'request-not-built', cause }),
);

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

/** What the 500 says; it cannot throw, whatever was thrown or rejected. */
function describeCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : 'the request could not be answered';
}

const writeFailureToNode = Result.fromThrowable(
  (response: ServerResponse, failure: InternalFailure) => {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    writeRefusal(response, 500, errorBody('internal-error', describeCause(failure.cause)));
  },
  () => 'the connection could not be answered' as const,
);

/** Answers a failure with a 500, or closes the connection; nothing escapes it. */
function writeFailure(response: ServerResponse, failure: InternalFailure): void {
  writeFailureToNode(response, failure).orElse(function closeConnection() {
    response.destroy();
    return ok(undefined);
  });
}

/**
 * Adapts the request handler to Node's `http` and to Express, which hand in
 * `IncomingMessage` and `ServerResponse` rather than a `Request`. Express strips the
 * mount path from `url` and keeps it in `originalUrl`, so the handler sees the whole path.
 *
 * Nothing a caller sends makes it throw: a request that cannot be read as one is refused
 * with its reason, and a handler that throws or rejects is answered with a 500.
 */
export function toNodeListener(
  handler: RequestHandler,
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
    void buildRequest(url.value, request, method)
      .asyncAndThen(callHandler)
      .andThen((webResponse) => writeAnswer(response, webResponse))
      .match(
        () => undefined,
        (failure) => writeFailure(response, failure),
      );
  };
}
