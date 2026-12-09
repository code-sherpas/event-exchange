import { Result, ResultAsync, okAsync } from 'neverthrow';
import type { CallerIdentifier, CallerRejection, StoreFailure } from '../ports.js';
import type {
  ActivateRefusal,
  DumpFailure,
  DumpRefusal,
  OwnSubscriptionRefusal,
  Publisher,
  SubscribeRefusal,
} from '../publisher.js';
import type { ReceiveRefusal, Subscriber } from '../subscriber.js';
import { PROTOCOL_VERSION, type ErrorBody } from './routes.js';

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

function dumpFailure(failure: StoreFailure | DumpFailure): Response {
  switch (failure.kind) {
    case 'store-failure':
      return unavailable(failure);
    case 'dump-read-failure':
      return refuse(503, failure.kind, 'the current state could not be read; try again');
    case 'invalid-dump-item':
      return refuse(500, failure.kind, `${failure.type}: ${failure.problem}`);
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
      return refuse(422, refusal.kind, `event ${refusal.position}: ${refusal.issues.join('; ')}`);
  }
}

function readJson(request: Request): ResultAsync<unknown, Response> {
  return ResultAsync.fromPromise(request.json(), () =>
    refuse(400, 'invalid-json', 'the body is not JSON'),
  );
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

export function createRequestHandler(config: RequestHandlerConfig): RequestHandler {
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
        return readJson(request).andThen((body) => {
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
        return readJson(request).andThen((body) =>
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
