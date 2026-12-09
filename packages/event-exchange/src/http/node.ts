import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { Result, ResultAsync, err, ok, okAsync } from 'neverthrow';
import type { FailureOrigin, FailureReporter, ReportedFailure } from '../ports.js';
import { report, standardErrorReporter } from '../reporting.js';
import { summarizeError } from '../foreign-errors.js';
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

/** Why the `Request` could not be built: its class and code are all that is reported of it. */
function requestNotBuilt(cause: unknown): InternalFailure {
  return { kind: 'request-not-built', cause };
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

/**
 * The most of a request's body the listener lets arrive — read by the handler and dropped
 * after it — when `toNodeListener` is called on its own: 64 MiB, four times
 * `DEFAULT_MAX_REQUEST_BODY_BYTES`. `createEventExchange` lets four times its own
 * `maxRequestBodyBytes` arrive, never less than this.
 *
 * Dropping holds no memory — each chunk goes as it arrives — so the limit is on the bandwidth
 * one refused request may take: 64 MiB is about half a second at 1 Gbit/s and five at
 * 100 Mbit/s.
 */
export const DEFAULT_MAX_DISCARDED_BODY_BYTES = 64 * 1024 * 1024;

/**
 * The longest the listener waits for the rest of a body before answering anyway: 15 seconds,
 * what a publisher waits for an answer before it gives up. A body that takes longer is not
 * waited for, so a caller that announces a body and stalls cannot hold the connection.
 */
export const MAX_DISCARD_MS = 15_000;

/** How much of a body the listener lets arrive after the handler answered, and for how long. */
export interface DiscardLimits {
  readonly maxBodyBytes: number;
  readonly maxMs: number;
}

/**
 * The request's body as the handler reads it, and what the handler did not read. The handler
 * letting its stream go does not touch the request: Node's own stream would destroy it, and the
 * connection with it, before the answer had gone. What is left is the listener's to discard.
 */
interface NodeBody {
  readonly stream: ReadableStream<Uint8Array>;
  readonly source: ReadableStreamDefaultReader<Uint8Array>;
  /** Bytes the handler has read, and whether it read to the end. */
  readonly read: { bytes: number; ended: boolean };
}

function bodyOf(request: NodeRequest): NodeBody {
  const source = (Readable.toWeb(request) as ReadableStream<Uint8Array>).getReader();
  const read = { bytes: 0, ended: false };
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const chunk = await source.read();
        if (chunk.done) {
          read.ended = true;
          controller.close();
          return;
        }
        read.bytes += chunk.value.byteLength;
        controller.enqueue(chunk.value);
      },
      // Letting it go leaves the rest where it is: `discardRest` decides what becomes of it.
    },
    { highWaterMark: 0 },
  );
  return { stream, source, read };
}

const bodyOfOrFailure = Result.fromThrowable(bodyOf, requestNotBuilt);

/** The body the request carries, if it carries one; building its stream can still throw. */
function openBody(
  request: NodeRequest,
  method: string,
): Result<NodeBody | undefined, InternalFailure> {
  if (!carriesBody(request, method)) return ok(undefined);
  return bodyOfOrFailure(request);
}

const buildRequest = Result.fromThrowable(
  (url: URL, request: NodeRequest, method: string, body: NodeBody | undefined) => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (Array.isArray(value)) for (const item of value) headers.append(name, item);
      else if (value !== undefined) headers.set(name, value);
    }
    return new Request(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body: body.stream, duplex: 'half' }),
    } as RequestInit);
  },
  requestNotBuilt,
);

/**
 * What became of the part of the body the handler did not read, before the answer goes.
 *
 * - `nothing-left`: the handler read it all, or there was none; the connection is kept as Node
 *   keeps it.
 * - `discarded`: the handler answered before reading it to its end; the rest was read to its end
 *   and dropped — nothing is kept — so the caller — which, like `fetch`, sends
 *   the whole body before it reads the answer — receives the answer whole; it goes with
 *   `Connection: close`.
 * - `too-large`: the body is larger than the listener lets arrive. The answer goes at once with
 *   `Connection: close`, and the connection is closed behind it without reading the rest: a
 *   caller still sending may see the connection reset instead of the answer.
 * - `too-slow`: the rest did not arrive within `MAX_DISCARD_MS`. The answer goes at once with
 *   `Connection: close`, and the connection is closed behind it, as for `too-large`.
 * - `caller-gone`: the body stopped arriving before its end; there is no one to answer.
 */
type RestOfBody =
  | { readonly kind: 'nothing-left' }
  | { readonly kind: 'discarded' }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'too-slow' }
  | { readonly kind: 'caller-gone' };

/** Whether the request has a body: it says so with `Transfer-Encoding` or a `Content-Length` above 0. */
function carriesBody(request: NodeRequest, method: string): boolean {
  if (method === 'GET' || method === 'HEAD') return false;
  if (request.headers['transfer-encoding'] !== undefined) return true;
  const declared = declaredLength(request);
  return declared !== undefined && declared > 0;
}

/** `Content-Length`, when the caller sent one that is a number. */
function declaredLength(request: NodeRequest): number | undefined {
  const header = request.headers['content-length'];
  if (header === undefined || !/^\d+$/.test(header.trim())) return undefined;
  return Number(header.trim());
}

/** The next chunk, or `late` once `ms` have passed without one. */
function readWithin(
  source: ReadableStreamDefaultReader<Uint8Array>,
  ms: number,
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>> | 'late'> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>(function giveUpLater(resolve) {
    timer = setTimeout(resolve, Math.max(ms, 0), 'late');
  });
  return Promise.race([source.read(), late]).finally(function stopWaiting() {
    clearTimeout(timer);
  });
}

async function readAndDrop(body: NodeBody, limits: DiscardLimits): Promise<RestOfBody> {
  const giveUpAt = Date.now() + limits.maxMs;
  let total = body.read.bytes;
  for (;;) {
    const chunk = await readWithin(body.source, giveUpAt - Date.now());
    if (chunk === 'late') return { kind: 'too-slow' };
    if (chunk.done) return { kind: 'discarded' };
    total += chunk.value.byteLength;
    if (total > limits.maxBodyBytes) return { kind: 'too-large' };
  }
}

const readAndDropRest = ResultAsync.fromThrowable(readAndDrop, (): RestOfBody => ({
  kind: 'caller-gone',
}));

/**
 * Reads what the handler left of the body and drops it, up to `limits`. Never fails: each way
 * it ends is a `RestOfBody`.
 */
function discardRest(
  request: NodeRequest,
  body: NodeBody | undefined,
  limits: DiscardLimits,
): ResultAsync<RestOfBody, never> {
  if (body === undefined || body.read.ended) return okAsync({ kind: 'nothing-left' });
  const declared = declaredLength(request);
  if (declared !== undefined && declared > limits.maxBodyBytes)
    return okAsync({ kind: 'too-large' });
  return readAndDropRest(body, limits).orElse((gone) => okAsync(gone));
}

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
  (response: ServerResponse, webResponse: Response, body: ArrayBuffer, closing: boolean) => {
    response.statusCode = webResponse.status;
    webResponse.headers.forEach((value, name) => response.setHeader(name, value));
    if (closing) response.setHeader('connection', 'close');
    response.end(Buffer.from(body));
  },
  (cause): InternalFailure => ({ kind: 'handler-failed', cause }),
);

/** Whether the answer closes the connection, by what became of the body. */
function closesConnection(rest: RestOfBody): boolean {
  switch (rest.kind) {
    case 'nothing-left':
      return false;
    case 'discarded':
    case 'too-large':
    case 'too-slow':
    case 'caller-gone':
      return true;
  }
}

/**
 * Writes the handler's answer once what it left of the body has been dealt with; reading the
 * answer's body or writing its headers can still fail. A caller gone gets nothing.
 */
function writeAnswer(
  request: NodeRequest,
  response: ServerResponse,
  body: NodeBody | undefined,
  limits: DiscardLimits,
  webResponse: Response,
): ResultAsync<void, InternalFailure> {
  return ResultAsync.fromPromise(webResponse.arrayBuffer(), (cause): InternalFailure => ({
    kind: 'handler-failed',
    cause,
  })).andThen((answer) =>
    discardRest(request, body, limits).andThen(function writeOrDrop(rest) {
      if (rest.kind === 'caller-gone') {
        response.destroy();
        return ok(undefined);
      }
      return writeToNode(response, webResponse, answer, closesConnection(rest));
    }),
  );
}

/**
 * What the 500 says, always the same: what failed is the application's defect, and its
 * message can name internals the caller has no business reading. It goes to the reporter.
 */
const INTERNAL_ERROR_BODY = errorBody('internal-error', 'the request could not be answered');

const writeFailureToNode = Result.fromThrowable(
  (response: ServerResponse, request: NodeRequest) => {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    // What is left of the body is not read: the 500 closes the connection behind it.
    if (!request.complete) response.setHeader('connection', 'close');
    writeRefusal(response, 500, INTERNAL_ERROR_BODY);
  },
  () => 'the connection could not be answered' as const,
);

/** Answers a failure with a 500, or closes the connection; nothing escapes it. */
function writeFailure(response: ServerResponse, request: NodeRequest): void {
  writeFailureToNode(response, request).orElse(function closeConnection() {
    response.destroy();
    return ok(undefined);
  });
}

/**
 * What is reported: where the request was going and why it failed — the class and code of what
 * was thrown — never its body, its headers nor what was thrown says.
 */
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
    error: summarizeError(failure.cause),
  };
}

/**
 * What the handler threw, for the application's reporter only. Not when the `Request` could
 * not be built: `Headers` quotes the header it refused, and a header can carry a credential.
 */
function originOf(failure: InternalFailure): FailureOrigin | undefined {
  switch (failure.kind) {
    case 'handler-failed':
      return { error: failure.cause };
    case 'request-not-built':
      return undefined;
  }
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
 *
 * An answer the handler gives before reading the whole body — a 413, a 401 — goes once the rest
 * of the body has arrived and been dropped, with `Connection: close`, so a caller that sends the
 * whole body before reading, as `fetch` does, always receives it: closing the connection on a
 * body still arriving resets it, and the caller sees a broken connection instead of the answer.
 * A body larger than {@link DEFAULT_MAX_DISCARDED_BODY_BYTES} in all, or whose rest takes longer
 * than {@link MAX_DISCARD_MS} to arrive, is not waited for: the answer goes at once and the
 * connection is closed behind it, so its sender may see it broken instead.
 */
export function toNodeListener(
  handler: RequestHandler,
  reporter: FailureReporter = standardErrorReporter,
): (request: NodeRequest, response: ServerResponse) => void {
  return createNodeListener(handler, reporter, {
    maxBodyBytes: DEFAULT_MAX_DISCARDED_BODY_BYTES,
    maxMs: MAX_DISCARD_MS,
  });
}

/**
 * {@link toNodeListener}, with the `limits` of what it lets arrive after the handler answered —
 * positive numbers the caller, `createEventExchange`, has derived from a limit it checked. Not
 * exported from the package.
 */
export function createNodeListener(
  handler: RequestHandler,
  reporter: FailureReporter,
  limits: DiscardLimits,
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
      // Its body, if it has one, is not read: the refusal closes the connection behind it.
      if (!request.complete) response.setHeader('connection', 'close');
      writeRefusal(response, status, body);
      return;
    }
    const target = url.value;
    void openBody(request, method)
      .andThen(function build(body) {
        return buildRequest(target, request, method, body).map((built) => ({ built, body }));
      })
      .asyncAndThen(function answer({ built, body }) {
        return callHandler(built).andThen((webResponse) =>
          writeAnswer(request, response, body, limits, webResponse),
        );
      })
      .match(
        () => undefined,
        function answerAndReport(failure) {
          const headersSent = response.headersSent;
          writeFailure(response, request);
          // It has already been answered: `report` hands it over and never fails.
          report(reporter, requestFailed(method, target, failure, headersSent), originOf(failure));
        },
      );
  };
}
