import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { Result, ResultAsync, err } from 'neverthrow';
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
  | { readonly kind: 'unsupported-method'; readonly method: string }
  | { readonly kind: 'unreadable-request'; readonly problem: string };

/**
 * The handler threw or rejected instead of answering, or its answer could not be written:
 * a defect, answered with a 500 while the headers are not yet sent.
 */
type HandlerFailure = { readonly kind: 'handler-failed'; readonly cause: unknown };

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
    case 'unreadable-request':
      return { status: 400, body: errorBody('malformed-request', malformed.problem) };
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

function describeProblem(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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
  (error): MalformedRequest => ({ kind: 'unreadable-request', problem: describeProblem(error) }),
);

/** Node's request as a `Request`, or why it cannot be one. */
function toWebRequest(request: NodeRequest): Result<Request, MalformedRequest> {
  const method = request.method ?? 'GET';
  if (FORBIDDEN_METHODS.has(method.toUpperCase()))
    return err({ kind: 'unsupported-method', method });
  return parseOrigin(request.headers.host ?? 'localhost')
    .andThen((origin) => parseTarget(request.originalUrl ?? request.url ?? '/', origin))
    .andThen((url) => buildRequest(url, request, method));
}

function writeRefusal(response: ServerResponse, status: number, body: string): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.end(body);
}

const writeHead = Result.fromThrowable(
  (response: ServerResponse, webResponse: Response, body: ArrayBuffer) => {
    response.statusCode = webResponse.status;
    webResponse.headers.forEach((value, name) => response.setHeader(name, value));
    response.end(Buffer.from(body));
  },
  (cause): HandlerFailure => ({ kind: 'handler-failed', cause }),
);

/** Writes the handler's answer; reading its body or writing its headers can still fail. */
function writeAnswer(
  response: ServerResponse,
  webResponse: Response,
): ResultAsync<void, HandlerFailure> {
  return ResultAsync.fromPromise(webResponse.arrayBuffer(), (cause): HandlerFailure => ({
    kind: 'handler-failed',
    cause,
  })).andThen((body) => writeHead(response, webResponse, body));
}

function writeFailure(response: ServerResponse, failure: HandlerFailure): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  writeRefusal(response, 500, errorBody('internal-error', String(failure.cause)));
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
  const callHandler = ResultAsync.fromThrowable(handler, (cause): HandlerFailure => ({
    kind: 'handler-failed',
    cause,
  }));

  return function eventExchangeNodeListener(request, response) {
    const webRequest = toWebRequest(request);
    if (webRequest.isErr()) {
      const { status, body } = refusalOf(webRequest.error);
      writeRefusal(response, status, body);
      return;
    }
    void callHandler(webRequest.value)
      .andThen((webResponse) => writeAnswer(response, webResponse))
      .match(
        () => undefined,
        (failure) => writeFailure(response, failure),
      );
  };
}
