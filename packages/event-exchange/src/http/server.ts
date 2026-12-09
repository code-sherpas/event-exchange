import { Result, ResultAsync, errAsync, okAsync } from 'neverthrow';
import type { CallerIdentifier, CallerRejection, InvalidDumpItem, StoreFailure } from '../ports.js';
import type {
  ActivateRefusal,
  DumpFailure,
  DumpRefusal,
  OwnSubscriptionRefusal,
  Publisher,
  SubscribeRefusal,
} from '../publisher.js';
import type { ReceiveRefusal, Subscriber } from '../subscriber.js';
import { describeSchemaViolation, describeWhereItFails } from '../schema.js';
import { PROTOCOL_VERSION, type ErrorBody } from './routes.js';

/**
 * The largest request body a route reads when the application sets no limit: 16 MiB.
 *
 * The largest body a publisher sends is a delivery of 100 events — `MAX_BATCH_SIZE` — each
 * carrying the whole state of its aggregate in an envelope of about half a kilobyte. 16 MiB
 * leaves some 160 KiB of JSON per aggregate in a full batch, dozens of times the few kilobytes
 * an aggregate usually takes. A subscriber of a publisher whose aggregates are larger raises
 * it: a body over the limit is refused with 413, which stops that publisher's queue.
 */
export const DEFAULT_MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;

export interface RequestHandlerConfig {
  /** The path prefix of the application's base URL, such as `/event-exchange`; empty for none. */
  readonly basePath: string;
  readonly callerIdentifier: CallerIdentifier;
  // The transaction type does not cross HTTP, so any publisher or subscriber will do.

  readonly publisher?: Publisher<any>;
  readonly subscriber?: Subscriber;
}

export type RequestHandler = (request: Request) => Promise<Response>;

function json(status: number, body: unknown): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function refuse(status: number, code: string, message: string): Response {
  const body: ErrorBody = { error: { code, message } };
  return json(status, body);
}

function unavailable(failure: StoreFailure): Response {
  return refuse(503, 'temporarily-unavailable', `could not ${failure.operation}; try again`);
}

function callerRefusal(rejection: CallerRejection): Response {
  switch (rejection.kind) {
    case 'rejected':
      return refuse(401, rejection.reason, rejection.message);
    case 'verifier-unavailable':
      return refuse(503, 'verifier-unavailable', rejection.message);
  }
}

function ownSubscriptionRefusal(refusal: OwnSubscriptionRefusal): Response {
  switch (refusal.kind) {
    case 'subscription-not-found':
      return refuse(404, refusal.kind, 'there is no such subscription');
    case 'not-your-subscription':
      return refuse(403, refusal.kind, 'the subscription belongs to another application');
  }
}

function subscribeRefusal(refusal: SubscribeRefusal): Response {
  switch (refusal.kind) {
    case 'invalid-request':
      return refuse(400, refusal.kind, refusal.problem);
    case 'unknown-type':
      return refuse(400, refusal.kind, `not published here: ${refusal.types.join(', ')}`);
    case 'not-authorized':
      return refuse(403, refusal.kind, `not authorized to receive: ${refusal.types.join(', ')}`);
    case 'different-types':
      return refuse(
        409,
        refusal.kind,
        `already subscribed to ${refusal.existing.join(', ')}; unsubscribe and subscribe again to change them`,
      );
  }
}

function dumpRefusal(refusal: DumpRefusal): Response {
  switch (refusal.kind) {
    case 'subscription-not-found':
    case 'not-your-subscription':
      return ownSubscriptionRefusal(refusal);
    case 'not-authorized':
      return refuse(
        403,
        refusal.kind,
        `no longer authorized to receive: ${refusal.types.join(', ')}`,
      );
    case 'not-in-initial-copy':
      return refuse(
        409,
        refusal.kind,
        'the initial copy is served only before the subscription is activated',
      );
    case 'type-not-in-subscription':
      return refuse(400, refusal.kind, `${refusal.type} is not in the subscription`);
    case 'invalid-request':
      return refuse(400, refusal.kind, refusal.problem);
  }
}

/**
 * What the subscriber is told about an item of the dump that is not valid: the type, the
 * aggregate and the fields that fail — never its data nor what the validator said, which may
 * quote it and which the subscriber keeps as its last error and reports.
 */
function describeInvalidDumpItem(type: string, item: InvalidDumpItem): string {
  switch (item.kind) {
    case 'no-subject':
      return `${type}: an item has no subject`;
    case 'no-positive-version':
      return `${type}: subject ${item.subject} has no positive version`;
    case 'does-not-satisfy-schema':
      return `${type}: subject ${item.subject}, version ${item.subjectVersion}, ${describeWhereItFails(item.where)}`;
  }
}

function dumpFailure(failure: StoreFailure | DumpFailure): Response {
  switch (failure.kind) {
    case 'store-failure':
      return unavailable(failure);
    case 'dump-read-failure':
      return refuse(503, failure.kind, 'the current state could not be read; try again');
    case 'invalid-dump-item':
      return refuse(500, failure.kind, describeInvalidDumpItem(failure.type, failure.item));
  }
}

function activateRefusal(refusal: ActivateRefusal): Response {
  switch (refusal.kind) {
    case 'subscription-not-found':
    case 'not-your-subscription':
      return ownSubscriptionRefusal(refusal);
    case 'not-authorized':
      return refuse(
        403,
        refusal.kind,
        `no longer authorized to receive: ${refusal.types.join(', ')}`,
      );
    case 'subscription-stopped':
      return refuse(409, refusal.kind, 'the subscription is stopped');
  }
}

function receiveRefusal(refusal: ReceiveRefusal): Response {
  switch (refusal.kind) {
    case 'invalid-batch':
      return refuse(400, refusal.kind, refusal.problem);
    case 'subscription-not-found':
    case 'not-your-subscription':
      return ownSubscriptionRefusal(refusal);
    case 'type-not-in-subscription':
      return refuse(400, refusal.kind, `event ${refusal.position} is a ${refusal.type}`);
    case 'event-does-not-satisfy-schema':
      return refuse(
        422,
        refusal.kind,
        `event ${refusal.position}: ${describeSchemaViolation(refusal.type, refusal.where)}`,
      );
  }
}

function bodyTooLarge(maxBytes: number): Response {
  return refuse(
    413,
    'body-too-large',
    `the body is larger than the ${maxBytes} bytes this application accepts (maxRequestBodyBytes)`,
  );
}

function unreadableBody(): Response {
  return refuse(400, 'unreadable-body', 'the body could not be read to its end');
}

/** `Content-Length`, when the caller sent one that is a number; a body without it is counted as it arrives. */
function declaredLength(request: Request): number | undefined {
  const header = request.headers.get('content-length');
  if (header === null || !/^\d+$/.test(header.trim())) return undefined;
  return Number(header.trim());
}

type BodyRead =
  { readonly kind: 'read'; readonly bytes: Uint8Array } | { readonly kind: 'too-large' };

/** What it starts with when `Content-Length` says nothing: it grows, by doubling, as the body arrives. */
const INITIAL_BUFFER_BYTES = 64 * 1024;

/**
 * Copies the body into one buffer, chunk by chunk, and stops at the first chunk that passes
 * `maxBytes`, letting the stream go without reading the rest. Each chunk is copied and dropped,
 * so a body in many tiny chunks holds no more than its bytes.
 */
async function readUpTo(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  declared: number | undefined,
): Promise<BodyRead> {
  const reader = body.getReader();
  let buffer: Uint8Array = new Uint8Array(Math.min(declared ?? INITIAL_BUFFER_BYTES, maxBytes));
  let received = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return { kind: 'read', bytes: buffer.subarray(0, received) };
    const length = received + chunk.value.byteLength;
    if (length > maxBytes) {
      await reader.cancel().catch(ignore);
      return { kind: 'too-large' };
    }
    if (length > buffer.byteLength) buffer = grown(buffer, length, maxBytes);
    buffer.set(chunk.value, received);
    received = length;
  }
}

function ignore(): void {}

function grown(buffer: Uint8Array, needed: number, maxBytes: number): Uint8Array {
  const larger = new Uint8Array(Math.min(Math.max(needed, buffer.byteLength * 2), maxBytes));
  larger.set(buffer);
  return larger;
}

/** A stream that fails while it is read — the caller went away mid-body — is unreadable. */
const readBodyUpTo = ResultAsync.fromThrowable(readUpTo, unreadableBody);

/**
 * The body up to `maxBytes`. Nothing is read at all when `Content-Length` already passes it:
 * the stream is left alone, and the server that owns the connection discards it.
 */
function readBodyBytes(request: Request, maxBytes: number): ResultAsync<Uint8Array, Response> {
  const declared = declaredLength(request);
  if (declared !== undefined && declared > maxBytes) return errAsync(bodyTooLarge(maxBytes));
  if (request.body === null) return okAsync(new Uint8Array(0));
  return readBodyUpTo(request.body, maxBytes, declared).andThen(function decideRead(read) {
    switch (read.kind) {
      case 'read':
        return okAsync(read.bytes);
      case 'too-large':
        return errAsync(bodyTooLarge(maxBytes));
    }
  });
}

/** As `Request.json()` reads it: UTF-8, a byte order mark ignored. */
const parseJson = Result.fromThrowable(
  (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes)),
  () => refuse(400, 'invalid-json', 'the body is not JSON'),
);

function readJson(request: Request, maxBytes: number): ResultAsync<unknown, Response> {
  return readBodyBytes(request, maxBytes).andThen(parseJson);
}

function settle(result: ResultAsync<Response, Response>): Promise<Response> {
  return result.match(
    (response) => response,
    (response) => response,
  );
}

type Route =
  | { readonly kind: 'subscribe' }
  | { readonly kind: 'unsubscribe'; readonly id: string }
  | { readonly kind: 'dump'; readonly id: string }
  | { readonly kind: 'activate'; readonly id: string }
  | { readonly kind: 'deliver' }
  | { readonly kind: 'wrong-method' }
  | { readonly kind: 'unknown' };

/** A malformed escape, such as `%E0%A4%A`, is a route that does not exist, not a crash. */
const decodePathSegment = Result.fromThrowable(
  (segment: string) => decodeURIComponent(segment),
  () => 'malformed-path' as const,
);

function matchRoute(method: string, path: string): Route {
  const segments = path.split('/').filter((segment) => segment !== '');
  if (segments[0] !== PROTOCOL_VERSION) return { kind: 'unknown' };
  const [, resource, id, action] = segments;
  const expect = (wanted: string, route: Route): Route =>
    method === wanted ? route : { kind: 'wrong-method' };
  if (resource === 'deliveries' && segments.length === 2)
    return expect('POST', { kind: 'deliver' });
  if (resource !== 'subscriptions') return { kind: 'unknown' };
  if (segments.length === 2) return expect('POST', { kind: 'subscribe' });
  if (id === undefined) return { kind: 'unknown' };
  const decodedId = decodePathSegment(id);
  if (decodedId.isErr()) return { kind: 'unknown' };
  const decoded = decodedId.value;
  if (segments.length === 3) return expect('DELETE', { kind: 'unsubscribe', id: decoded });
  if (segments.length === 4 && action === 'dump')
    return expect('GET', { kind: 'dump', id: decoded });
  if (segments.length === 4 && action === 'activate')
    return expect('POST', { kind: 'activate', id: decoded });
  return { kind: 'unknown' };
}

function readStringArray(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
    ? value
    : undefined;
}

/** Every route, reading bodies up to {@link DEFAULT_MAX_REQUEST_BODY_BYTES}. */
export function createRequestHandler(config: RequestHandlerConfig): RequestHandler {
  return createBoundedRequestHandler(config, DEFAULT_MAX_REQUEST_BODY_BYTES);
}

/**
 * Every route, reading bodies up to `maxBodyBytes`, a positive whole number that the caller —
 * `createEventExchange` — has checked. Not exported from the package, so no unchecked limit
 * reaches it.
 */
export function createBoundedRequestHandler(
  config: RequestHandlerConfig,
  maxBodyBytes: number,
): RequestHandler {
  const basePath = config.basePath.replace(/\/+$/, '');
  const { publisher, subscriber } = config;

  function handlePublisherRoute(
    own: Publisher<any>,
    route: Route & { readonly kind: 'subscribe' | 'unsubscribe' | 'dump' | 'activate' },
    caller: string,
    request: Request,
  ): ResultAsync<Response, Response> {
    switch (route.kind) {
      case 'subscribe':
        return readJson(request, maxBodyBytes).andThen((body) => {
          const { types, deliveryUrl } = (body ?? {}) as Record<string, unknown>;
          const typeList = readStringArray(types);
          if (typeList === undefined || typeof deliveryUrl !== 'string')
            return okAsync(
              refuse(400, 'invalid-request', 'expected { types: string[], deliveryUrl: string }'),
            );
          return own
            .subscribe(caller, { types: typeList, deliveryUrl })
            .map((outcome) =>
              outcome.match(
                ({ created, id, state }) => json(created ? 201 : 200, { id, state }),
                subscribeRefusal,
              ),
            )
            .orElse((failure) => okAsync(unavailable(failure)));
        });
      case 'unsubscribe':
        return own
          .unsubscribeFor(caller, route.id)
          .map((outcome) => outcome.match(() => json(204, null), ownSubscriptionRefusal))
          .orElse((failure) => okAsync(unavailable(failure)));
      case 'dump': {
        const parameters = new URL(request.url).searchParams;
        const type = parameters.get('type');
        const limit = Number(parameters.get('limit') ?? '100');
        if (type === null) return okAsync(refuse(400, 'invalid-request', 'the type is missing'));
        return own
          .dumpPage(caller, {
            subscriptionId: route.id,
            type,
            cursor: parameters.get('cursor'),
            limit,
          })
          .map((outcome) =>
            outcome.match(
              (page) =>
                json(200, {
                  items: page.items.map((item) => ({
                    subject: item.subject,
                    subjectversion: item.subjectVersion,
                    data: item.data,
                  })),
                  nextCursor: page.nextCursor,
                }),
              dumpRefusal,
            ),
          )
          .orElse((failure) => okAsync(dumpFailure(failure)));
      }
      case 'activate':
        return own
          .activate(caller, route.id)
          .map((outcome) => outcome.match(() => json(200, { state: 'active' }), activateRefusal))
          .orElse((failure) => okAsync(unavailable(failure)));
    }
  }

  function handleRoute(
    route: Route,
    caller: string,
    request: Request,
  ): ResultAsync<Response, Response> {
    switch (route.kind) {
      case 'subscribe':
      case 'unsubscribe':
      case 'dump':
      case 'activate':
        if (publisher === undefined)
          return okAsync(refuse(404, 'unknown-route', 'this application publishes nothing'));
        return handlePublisherRoute(publisher, route, caller, request);
      case 'deliver':
        if (subscriber === undefined)
          return okAsync(refuse(404, 'unknown-route', 'this application subscribes to nothing'));
        return readJson(request, maxBodyBytes).andThen((body) =>
          subscriber
            .receive(caller, body)
            .map((outcome) =>
              outcome.match(({ acceptedUpTo }) => json(200, { acceptedUpTo }), receiveRefusal),
            )
            .orElse((failure) => okAsync(unavailable(failure))),
        );
      case 'wrong-method':
        return okAsync(refuse(405, 'method-not-allowed', `${request.method} is not allowed here`));
      case 'unknown':
        return okAsync(refuse(404, 'unknown-route', 'no such route'));
    }
  }

  return function handleEventExchangeRequest(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (basePath !== '' && path !== basePath && !path.startsWith(`${basePath}/`))
      return Promise.resolve(refuse(404, 'unknown-route', 'no such route'));
    const route = matchRoute(request.method, path.slice(basePath.length));
    if (route.kind === 'unknown')
      return Promise.resolve(refuse(404, 'unknown-route', 'no such route'));
    // Every route is for applications only: the caller is identified before anything else.
    return settle(
      config.callerIdentifier
        .identify(request.headers.get('authorization') ?? undefined)
        .mapErr(callerRefusal)
        .andThen((caller) => handleRoute(route, caller, request)),
    );
  };
}
