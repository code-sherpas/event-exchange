import { ResultAsync, err, errAsync, ok, okAsync, type Result } from 'neverthrow';
import {
  describeError,
  formatInstant,
  type Availability,
  type AvailabilitySignal,
  type AvailabilitySignalFailure,
  type AvailabilitySituation,
  type QueueReference,
} from '@code-sherpas/event-exchange';

/*
 * The availability signal as a heartbeat, decided by David on 2026-12-11 in place of the
 * incoming webhook, which Better Stack's free plan does not include: one heartbeat per
 * application, which expects a request every minute.
 *
 * - Nothing needs a person: `GET <url>`. A heartbeat that had an incident open resolves it, as
 *   Better Stack's documentation implies — not yet confirmed against a real heartbeat
 *   (2026-12-11): `event-exchange test-alert` against one confirms it.
 * - Something does: `POST <url>/fail`, with what, as text. The heartbeat opens an incident,
 *   or keeps it open.
 * - Nothing arrives within the heartbeat's period and grace: the heartbeat opens an incident
 *   by itself. That is how an application, or its runner, that is down alerts.
 *
 * The URL is a secret — whoever has it can open and resolve the application's incidents — so
 * nothing this package returns or reports carries it.
 */

export interface HeartbeatSignalConfig {
  /** The heartbeat's URL, from the application's environment: a secret. */
  readonly url: string;
  /** How long to wait for the heartbeat's answer: 10 seconds when left out. */
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
}

export type HeartbeatConfigurationError = {
  readonly kind: 'invalid-configuration';
  readonly problems: readonly string[];
};

const DEFAULT_TIMEOUT_MS = 10_000;
/** The most text a failure carries: a heartbeat keeps a bounded output. */
export const MAX_FAILURE_TEXT_LENGTH = 10_000;

function isLocal(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/** Checks the URL without ever writing it in a problem: it is a secret. */
function checkUrl(url: string): Result<URL, HeartbeatConfigurationError> {
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  if (parsed === undefined)
    return err({ kind: 'invalid-configuration', problems: ['the heartbeat URL is not a URL'] });
  if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocal(parsed.hostname)))
    return ok(parsed);
  return err({
    kind: 'invalid-configuration',
    problems: ['the heartbeat URL must be https (http only for localhost, in tests)'],
  });
}

function checkTimeout(timeoutMs: number | undefined): Result<number, HeartbeatConfigurationError> {
  if (timeoutMs === undefined) return ok(DEFAULT_TIMEOUT_MS);
  if (Number.isSafeInteger(timeoutMs) && timeoutMs > 0) return ok(timeoutMs);
  return err({
    kind: 'invalid-configuration',
    problems: [`timeoutMs must be a positive whole number of milliseconds, not ${timeoutMs}`],
  });
}

function describeQueue(queue: QueueReference): string {
  switch (queue.kind) {
    case 'delivery':
      return `the delivery of subscription ${queue.subscriptionId} to ${queue.subscriber}`;
    case 'processing':
      return `the processing of subscription ${queue.subscriptionId} from ${queue.publisher}`;
    case 'subscribing':
      return `subscribing to ${queue.publisher}`;
  }
}

/** One line per situation, in English: what it is, where, since when, and its last error. */
export function describeSituation(situation: AvailabilitySituation): string {
  switch (situation.kind) {
    case 'queue-stopped':
      return `a queue stopped: ${describeQueue(situation.queue)}, since ${formatInstant(situation.since)}; it resumes only by hand. Last error: ${situation.lastError}`;
    case 'failing-for-an-hour':
      return `failing for an hour or more: ${describeQueue(situation.queue)}, since ${formatInstant(situation.since)}. Last error: ${situation.lastError}`;
    case 'credentials-rejected':
      return `this application's credentials were refused calling ${situation.towards}, failing since ${formatInstant(situation.since)}. Last error: ${situation.lastError}`;
    case 'subscription-refused':
      return `${situation.publisher} refused the subscription this application declares, failing since ${formatInstant(situation.since)}. Last error: ${situation.lastError}`;
    case 'initial-copy-stuck':
      return `subscription ${situation.subscriptionId} of ${situation.subscriber} has been in initial copy since ${formatInstant(situation.since)}`;
    case 'test-alert':
      return `a test alert, asked for from the command line at ${formatInstant(situation.requestedAt)}: it closes on its own`;
  }
}

/** The text the heartbeat keeps with a failure, cut to `MAX_FAILURE_TEXT_LENGTH`. */
export function describeUnavailability(
  availability: Availability & { readonly kind: 'unavailable' },
): string {
  const text = [
    `${availability.application}: its event exchange needs a person (${availability.situations.length})`,
    ...availability.situations.map((situation) => `- ${describeSituation(situation)}`),
    'The detail: `event-exchange status` in the application’s shell.',
  ].join('\n');
  return text.length <= MAX_FAILURE_TEXT_LENGTH
    ? text
    : `${text.slice(0, MAX_FAILURE_TEXT_LENGTH - 1)}…`;
}

function unreachable(message: string): AvailabilitySignalFailure {
  return { kind: 'unreachable', message };
}

export function createHeartbeatSignal(
  config: HeartbeatSignalConfig,
): Result<AvailabilitySignal, HeartbeatConfigurationError> {
  const checked = checkUrl(config.url);
  const timeout = checkTimeout(config.timeoutMs);
  if (checked.isErr() || timeout.isErr())
    return err({
      kind: 'invalid-configuration',
      problems: [
        ...(checked.isErr() ? checked.error.problems : []),
        ...(timeout.isErr() ? timeout.error.problems : []),
      ],
    });
  const url = checked.value;
  const timeoutMs = timeout.value;
  const fetchImplementation = config.fetch ?? fetch;
  const failUrl = new URL(url);
  failUrl.pathname = `${url.pathname.replace(/\/+$/, '')}/fail`;

  const send = ResultAsync.fromThrowable(
    function sendToTheHeartbeat(target: URL, init: RequestInit): Promise<Response> {
      return fetchImplementation(target, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    },
    // Its class and code only: what fetch says can quote the URL, which is a secret.
    (error) => unreachable(`the heartbeat did not answer: ${describeError(error)}`),
  );

  function answered(response: Response): ResultAsync<void, AvailabilitySignalFailure> {
    // The body is not needed: drop it, so the connection is not kept waiting for it.
    void response.body?.cancel().catch(function bodyAlreadyGone() {
      return undefined;
    });
    if (response.ok) return okAsync(undefined);
    if (
      response.status >= 400 &&
      response.status < 500 &&
      response.status !== 408 &&
      response.status !== 429
    )
      return errAsync({
        kind: 'refused',
        status: response.status,
        message: 'the heartbeat refused the signal: its URL may be wrong, or the heartbeat gone',
      });
    return errAsync(unreachable(`the heartbeat answered ${response.status}`));
  }

  return ok({
    signal(availability: Availability): ResultAsync<void, AvailabilitySignalFailure> {
      switch (availability.kind) {
        case 'available':
          return send(url, { method: 'GET' }).andThen(answered);
        case 'unavailable':
          return send(failUrl, {
            method: 'POST',
            headers: { 'content-type': 'text/plain; charset=utf-8' },
            body: describeUnavailability(availability),
          }).andThen(answered);
      }
    },
  });
}
