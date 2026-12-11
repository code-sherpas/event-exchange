import { ResultAsync, okAsync } from 'neverthrow';
import type { AvailabilitySignalFailure, CallFailure, Clock, StoreFailure } from './ports.js';
import type { AvailabilityBeat } from './beat.js';
import type { Publisher, PublisherSubscriptionReport } from './publisher.js';
import type { Subscriber, SubscriberSubscriptionReport } from './subscriber.js';
import { systemClock } from './defaults.js';
import { describeError } from './foreign-errors.js';

/**
 * The command line each application exposes in its own environment — the shell of its
 * hosting platform — with its own configuration:
 *
 *   status                  every queue: its state, what is pending, the oldest, the last error
 *   resume <subscription>   resumes a stopped queue and retries it at once
 *   unsubscribe <subscription>
 *   test-alert              signals a test situation, then the real availability, so an alert
 *                           opens and closes where the application's alerts arrive
 */

export interface CommandLineOutcome {
  readonly exitCode: 0 | 1 | 2;
  readonly output: string;
}

export interface CommandLineConfig {
  readonly publisher?: Publisher<any>;
  readonly subscriber?: Subscriber;
  /** The application's availability signal, when it has one. */
  readonly availability?: AvailabilityBeat;
  readonly clock?: Clock;
}

const USAGE = [
  'usage: event-exchange <command>',
  '  status                       the state of every queue',
  '  resume <subscription-id>     resume a stopped queue',
  '  unsubscribe <subscription-id>',
  '  test-alert                   open a test alert, then close it',
].join('\n');

function age(since: Date | undefined, now: Date): string {
  if (since === undefined) return '-';
  const seconds = Math.max(0, Math.round((now.getTime() - since.getTime()) / 1000));
  if (seconds < 120) return `${seconds}s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

function describePublisherLine(report: PublisherSubscriptionReport, now: Date): string {
  const { subscription } = report;
  let state: string;
  let lastError = '-';
  switch (subscription.status.kind) {
    case 'initial-copy':
      state = 'initial-copy';
      break;
    case 'active':
      switch (subscription.status.health.kind) {
        case 'healthy':
          state = 'active';
          break;
        case 'retrying':
          state = `active, retrying since ${age(subscription.status.health.failingSince, now)} ago`;
          lastError = subscription.status.health.lastError;
          break;
      }
      break;
    case 'stopped':
      state = 'STOPPED';
      lastError = subscription.status.lastError;
      break;
  }
  return [
    `delivery ${subscription.id} to ${subscription.subscriber}`,
    `  types: ${subscription.types.join(', ')}`,
    `  state: ${state}`,
    `  pending: ${report.pending}, oldest: ${age(report.oldestPending, now)}, accepted up to ${subscription.acceptedUpTo}`,
    `  last error: ${lastError}`,
  ].join('\n');
}

function describeSubscriberLine(report: SubscriberSubscriptionReport, now: Date): string {
  const { subscription } = report;
  let state: string;
  let lastError = '-';
  switch (subscription.processing.kind) {
    case 'running':
      switch (subscription.processing.health.kind) {
        case 'healthy':
          state = 'processing';
          break;
        case 'retrying':
          state = `processing, retrying since ${age(subscription.processing.health.failingSince, now)} ago`;
          lastError = subscription.processing.health.lastError;
          break;
      }
      break;
    case 'stopped':
      state = 'STOPPED';
      lastError = subscription.processing.lastError;
      break;
  }
  return [
    `processing ${subscription.id} from ${subscription.publisher}`,
    `  types: ${subscription.types.join(', ')}`,
    `  state: ${state}`,
    `  pending: ${report.inbox.count}, oldest: ${age(report.inbox.oldest, now)}, received up to ${subscription.lastReceivedPosition}`,
    `  last error: ${lastError}`,
  ].join('\n');
}

function failed(failure: StoreFailure | CallFailure | SignalNotGiven): CommandLineOutcome {
  switch (failure.kind) {
    case 'signal-not-given':
      return {
        exitCode: 1,
        output: `the availability signal failed ${failure.step}: ${describeSignalFailure(failure.failure)}`,
      };
    case 'store-failure':
      return {
        exitCode: 1,
        // Its class and code, never its message: command output ends up in logs too.
        output: `the database failed to ${failure.operation}: ${describeError(failure.cause)}`,
      };
    case 'unreachable':
    case 'credentials-rejected':
      return { exitCode: 1, output: `the publisher could not be reached: ${failure.message}` };
    case 'refused':
      return { exitCode: 1, output: `the publisher refused: ${failure.code}: ${failure.message}` };
  }
}

/** The availability signal failed, at the test situation or at the real availability after it. */
type SignalNotGiven = {
  readonly kind: 'signal-not-given';
  readonly step: 'signalling the test situation' | 'signalling the availability after it';
  readonly failure: AvailabilitySignalFailure;
};

function describeSignalFailure(failure: AvailabilitySignalFailure): string {
  switch (failure.kind) {
    case 'unreachable':
      return failure.message;
    case 'refused':
      return `refused with ${failure.status}: ${failure.message}`;
  }
}

function testAlert(
  availability: AvailabilityBeat,
  now: Date,
): ResultAsync<CommandLineOutcome, StoreFailure | SignalNotGiven> {
  return (
    availability
      .current()
      .andThen((before) =>
        availability
          .give({
            kind: 'unavailable',
            application: before.application,
            situations: [{ kind: 'test-alert', requestedAt: now }],
          })
          .mapErr((failure): SignalNotGiven => ({
            kind: 'signal-not-given',
            step: 'signalling the test situation',
            failure,
          })),
      )
      // Worked out again, so what is signalled last is what holds now.
      .andThen(() => availability.current())
      .andThen((after) =>
        availability
          .give(after)
          .mapErr((failure): SignalNotGiven => ({
            kind: 'signal-not-given',
            step: 'signalling the availability after it',
            failure,
          }))
          .map((): CommandLineOutcome => {
            switch (after.kind) {
              case 'available':
                return {
                  exitCode: 0,
                  output:
                    'signalled a test situation, then «available»: the test alert opens and closes',
                };
              case 'unavailable':
                return {
                  exitCode: 0,
                  output: `signalled a test situation, then the ${after.situations.length} situation(s) that hold now: the alert stays open for them (see status)`,
                };
            }
          }),
      )
  );
}

type Change =
  'resumed' | 'deleted' | 'not-found' | 'not-stopped' | 'not-authorized' | 'changed-meanwhile';

function reportChange(id: string, change: Change, done: string): CommandLineOutcome {
  switch (change) {
    case 'resumed':
    case 'deleted':
      return { exitCode: 0, output: `${id}: ${done}` };
    case 'not-found':
      return { exitCode: 1, output: `${id}: there is no such subscription here` };
    case 'not-stopped':
      return { exitCode: 1, output: `${id}: it is not stopped, so there is nothing to resume` };
    case 'not-authorized':
      return {
        exitCode: 1,
        output: `${id}: the subscriber is not on the allow list for these types; add it back first`,
      };
    case 'changed-meanwhile':
      return {
        exitCode: 1,
        output: `${id}: it changed while this ran; look at the status and try again`,
      };
  }
}

/** Runs one command against both roles this application plays. */
export function runCommandLine(
  args: readonly string[],
  config: CommandLineConfig,
): Promise<CommandLineOutcome> {
  const clock = config.clock ?? systemClock;
  const [command, id] = args;
  const { publisher, subscriber } = config;

  function both<T>(
    onPublisher: (own: NonNullable<typeof publisher>) => ResultAsync<T, StoreFailure | CallFailure>,
    onSubscriber: (
      own: NonNullable<typeof subscriber>,
    ) => ResultAsync<T, StoreFailure | CallFailure>,
  ): ResultAsync<readonly T[], StoreFailure | CallFailure> {
    return ResultAsync.combine([
      ...(publisher === undefined ? [] : [onPublisher(publisher)]),
      ...(subscriber === undefined ? [] : [onSubscriber(subscriber)]),
    ]);
  }

  /** A subscription id belongs to one side only; the first that knows it acts. */
  function onWhicheverKnows(act: {
    readonly publisher: (
      own: NonNullable<typeof publisher>,
    ) => ResultAsync<Change, StoreFailure | CallFailure>;
    readonly subscriber: (
      own: NonNullable<typeof subscriber>,
    ) => ResultAsync<Change, StoreFailure | CallFailure>;
  }): ResultAsync<Change, StoreFailure | CallFailure> {
    const viaPublisher =
      publisher === undefined ? okAsync<Change, never>('not-found') : act.publisher(publisher);
    return viaPublisher.andThen((change) =>
      change === 'not-found' && subscriber !== undefined
        ? act.subscriber(subscriber)
        : okAsync(change),
    );
  }

  const known = ['status', 'resume', 'unsubscribe', 'test-alert'] as const;
  type Command = (typeof known)[number];
  if (!(known as readonly (string | undefined)[]).includes(command))
    return Promise.resolve({ exitCode: 2, output: USAGE });
  let outcome: ResultAsync<CommandLineOutcome, StoreFailure | CallFailure | SignalNotGiven>;
  switch (command as Command) {
    case 'status': {
      const now = clock.now();
      outcome = both<string[]>(
        (own) =>
          own
            .status()
            .map((reports) => reports.map((report) => describePublisherLine(report, now))),
        (own) =>
          own
            .status()
            .map((reports) => reports.map((report) => describeSubscriberLine(report, now))),
      ).map((sections) => {
        const lines = sections.flat();
        return {
          exitCode: 0,
          output: lines.length === 0 ? 'no subscriptions' : lines.join('\n\n'),
        };
      });
      break;
    }
    case 'resume':
      if (id === undefined) return Promise.resolve({ exitCode: 2, output: USAGE });
      outcome = onWhicheverKnows({
        publisher: (own) => own.resume(id),
        subscriber: (own) => own.resume(id),
      }).map((change) => reportChange(id, change, 'resumed; it is retried at once'));
      break;
    case 'unsubscribe':
      if (id === undefined) return Promise.resolve({ exitCode: 2, output: USAGE });
      outcome = onWhicheverKnows({
        publisher: (own) => own.unsubscribe(id),
        subscriber: (own) => own.unsubscribe(id),
      }).map((change) => reportChange(id, change, 'unsubscribed, with everything it had pending'));
      break;
    case 'test-alert':
      if (config.availability === undefined)
        return Promise.resolve({
          exitCode: 1,
          output: 'no availability signal is configured in this application',
        });
      outcome = testAlert(config.availability, clock.now());
      break;
  }
  return outcome.match(
    (result) => result,
    (failure) => failed(failure),
  );
}
