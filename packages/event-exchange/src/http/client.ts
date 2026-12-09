import { Result, ResultAsync, errAsync, okAsync } from 'neverthrow';
import type {
  CallFailure,
  CredentialFailure,
  CredentialProvider,
  DumpItem,
  DumpPage,
  PublisherClient,
  SubscriberClient,
  SubscriptionState,
} from '../ports.js';
import { joinUrl, routes } from './routes.js';

export interface HttpClientConfig {
  readonly credentials: CredentialProvider;
  /** Every call fails with `unreachable` past this deadline. */
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 15_000;

type Answer = { readonly status: number; readonly body: unknown };

const TOKEN_REFUSALS_A_NEW_TOKEN_FIXES: readonly string[] = ['expired-token', 'invalid-token'];

const parseJson = Result.fromThrowable(
  (text: string): unknown => JSON.parse(text),
  () => 'not-json' as const,
);

function credentialFailure(failure: CredentialFailure): CallFailure {
  switch (failure.kind) {
    case 'provider-unavailable':
      return { kind: 'unreachable', message: `no credential: ${failure.message}` };
    case 'credentials-rejected':
      return { kind: 'credentials-rejected', message: failure.message };
  }
}

function errorOf(body: unknown): { readonly code: string; readonly message: string } {
  const error = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  return {
    code: typeof error?.code === 'string' ? error.code : 'unknown',
    message: typeof error?.message === 'string' ? error.message : 'no message',
  };
}

/**
 * The applications whose credential this client forgot since its last answered call. A
 * refused credential is forgotten once: if the new one is refused too, the problem is the
 * configuration, and asking the provider for another on every retry would only spend its
 * quota.
 */
type ForgottenSinceLastSuccess = Set<string>;

/**
 * Both ways a call fails come out as one `CallFailure`: the other side answered with a
 * refusal, or it did not answer.
 */
function call(
  config: HttpClientConfig,
  forgotten: ForgottenSinceLastSuccess,
  target: string,
  url: string,
  init: { readonly method: string; readonly body?: unknown },
): ResultAsync<Answer, CallFailure> {
  const doFetch = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return config.credentials
    .authorizationFor(target)
    .mapErr(credentialFailure)
    .andThen((authorization) =>
      ResultAsync.fromPromise(
        (async () => {
          const response = await doFetch(url, {
            method: init.method,
            headers: {
              authorization,
              accept: 'application/json',
              ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
            },
            ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
            signal: AbortSignal.timeout(timeoutMs),
          });
          const text = await response.text();
          const body: unknown = text === '' ? undefined : parseJson(text).unwrapOr(text);
          return { status: response.status, body };
        })(),
        (error): CallFailure => ({
          kind: 'unreachable',
          message: `${init.method} ${url}: ${error instanceof Error ? error.message : String(error)}`,
        }),
      ),
    )
    .andThen((answer): ResultAsync<Answer, CallFailure> => {
      if (answer.status >= 200 && answer.status < 300) {
        forgotten.delete(target);
        return okAsync(answer);
      }
      const { code, message } = errorOf(answer.body);
      if (answer.status === 401) {
        const rejected = errAsync<Answer, CallFailure>({
          kind: 'credentials-rejected',
          message: `${target} refused the credentials: ${code}: ${message}`,
        });
        // Only a refusal a new token can fix forgets the stored one. Asking for a token on
        // every refusal of a misconfiguration — an unknown application, another audience —
        // would spend the provider's monthly quota on retries that cannot succeed.
        if (!TOKEN_REFUSALS_A_NEW_TOKEN_FIXES.includes(code) || forgotten.has(target))
          return rejected;
        forgotten.add(target);
        return config.credentials.forget(target).andThen(() => rejected);
      }
      if (answer.status >= 500 || answer.status === 429 || answer.status === 408)
        return errAsync({
          kind: 'unreachable',
          message: `${target} answered ${answer.status} ${code}: ${message}`,
        });
      return errAsync({ kind: 'refused', status: answer.status, code, message });
    });
}

function invalidAnswer(target: string, what: string): CallFailure {
  return {
    kind: 'refused',
    status: 200,
    code: 'invalid-response',
    message: `${target} answered ${what}`,
  };
}

const STATES: readonly SubscriptionState[] = ['initial-copy', 'active', 'stopped'];

function isState(value: unknown): value is SubscriptionState {
  return typeof value === 'string' && (STATES as readonly string[]).includes(value);
}

function parseDumpItem(value: unknown): DumpItem | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { subject, subjectversion, data } = value as Record<string, unknown>;
  if (typeof subject !== 'string' || typeof subjectversion !== 'number' || !('data' in value))
    return undefined;
  return { subject, subjectVersion: subjectversion, data };
}

export interface HttpPublisherClientConfig extends HttpClientConfig {
  /** The base URL of each publisher, from the subscriber's environment. */
  readonly publishers: Readonly<Record<string, string>>;
}

export function createHttpPublisherClient(config: HttpPublisherClientConfig): PublisherClient {
  const forgotten: ForgottenSinceLastSuccess = new Set();
  function baseOf(publisher: string): ResultAsync<string, CallFailure> {
    const base = config.publishers[publisher];
    return base === undefined
      ? errAsync({
          kind: 'refused',
          status: 0,
          code: 'no-address',
          message: `no base URL is configured for ${publisher}`,
        })
      : okAsync(base);
  }

  return {
    subscribe(publisher, request) {
      return baseOf(publisher)
        .andThen((base) =>
          call(config, forgotten, publisher, joinUrl(base, routes.subscriptions), {
            method: 'POST',
            body: { types: request.types, deliveryUrl: request.deliveryUrl },
          }),
        )
        .andThen(({ status, body }) => {
          const { id, state } = (body ?? {}) as Record<string, unknown>;
          if (typeof id !== 'string' || !isState(state))
            return errAsync(invalidAnswer(publisher, 'a subscription without id or state'));
          return okAsync({ id, state, created: status === 201 });
        });
    },
    unsubscribe(publisher, subscriptionId) {
      return baseOf(publisher)
        .andThen((base) =>
          call(config, forgotten, publisher, joinUrl(base, routes.subscription(subscriptionId)), {
            method: 'DELETE',
          }),
        )
        .map(() => 'deleted' as const)
        .orElse((failure) =>
          failure.kind === 'refused' && failure.status === 404
            ? okAsync('not-found' as const)
            : errAsync(failure),
        );
    },
    dumpPage(publisher, request) {
      return baseOf(publisher)
        .andThen((base) => {
          const query = new URLSearchParams({ type: request.type, limit: String(request.limit) });
          if (request.cursor !== null) query.set('cursor', request.cursor);
          return call(
            config,
            forgotten,
            publisher,
            `${joinUrl(base, routes.dump(request.subscriptionId))}?${query}`,
            {
              method: 'GET',
            },
          );
        })
        .andThen(({ body }): ResultAsync<DumpPage, CallFailure> => {
          const { items, nextCursor } = (body ?? {}) as Record<string, unknown>;
          if (!Array.isArray(items) || (nextCursor !== null && typeof nextCursor !== 'string'))
            return errAsync(invalidAnswer(publisher, 'a page without items or cursor'));
          const parsed = items.map(parseDumpItem);
          if (parsed.some((item) => item === undefined))
            return errAsync(invalidAnswer(publisher, 'an item without subject, version or data'));
          return okAsync({ items: parsed as DumpItem[], nextCursor });
        });
    },
    activate(publisher, subscriptionId) {
      return baseOf(publisher)
        .andThen((base) =>
          call(config, forgotten, publisher, joinUrl(base, routes.activate(subscriptionId)), {
            method: 'POST',
          }),
        )
        .map(() => undefined);
    },
  };
}

export function createHttpSubscriberClient(config: HttpClientConfig): SubscriberClient {
  const forgotten: ForgottenSinceLastSuccess = new Set();
  return {
    deliver(target, batch) {
      return call(config, forgotten, target.subscriber, target.deliveryUrl, {
        method: 'POST',
        body: { subscription: batch.subscriptionId, events: batch.events },
      }).andThen(({ body }) => {
        const acceptedUpTo = (body as { acceptedUpTo?: unknown } | null)?.acceptedUpTo;
        return typeof acceptedUpTo === 'number' && Number.isSafeInteger(acceptedUpTo)
          ? okAsync({ acceptedUpTo })
          : errAsync(invalidAnswer(target.subscriber, 'without acceptedUpTo'));
      });
    },
  };
}
