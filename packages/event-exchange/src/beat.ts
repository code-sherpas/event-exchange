import { ResultAsync, okAsync } from 'neverthrow';
import { availabilityOf, type Availability, type AvailabilitySituation } from './availability.js';
import type {
  AvailabilitySignal,
  AvailabilitySignalFailure,
  Clock,
  FailureReporter,
  StoreFailure,
} from './ports.js';
import { report } from './reporting.js';
import { describeError } from './foreign-errors.js';
import { LONG_FAILURE_MS } from './subscriptions.js';

/*
 * The availability signal, given once a minute by the runner of the instance that holds the
 * lease: one instance per application, so the signal never contradicts itself. Decided by
 * David on 2026-12-11: a heartbeat per application, which opens an alert when the signal says
 * a situation needs a person, and also when the signal stops arriving.
 */

/** How often the signal is given. */
export const AVAILABILITY_SIGNAL_EVERY_MS = 60_000;

export interface AvailabilityBeatConfig {
  readonly application: string;
  readonly signal: AvailabilitySignal;
  readonly reporter: FailureReporter;
  readonly clock: Clock;
  /** Every role this application plays, each answering what in it needs a person. */
  readonly situations: readonly (() => ResultAsync<
    readonly AvailabilitySituation[],
    StoreFailure
  >)[];
}

export interface AvailabilityBeat {
  /** A runner step: gives the signal when a minute has gone by since the last one. */
  beat(): ResultAsync<void, StoreFailure>;
  /** The availability as it stands, worked out now. */
  current(): ResultAsync<Availability, StoreFailure>;
  /** Gives this availability now, whatever the minute: for the command line. */
  give(availability: Availability): ResultAsync<void, AvailabilitySignalFailure>;
}

function describeSignalFailure(failure: AvailabilitySignalFailure): string {
  switch (failure.kind) {
    case 'unreachable':
      return failure.message;
    case 'refused':
      return `refused with ${failure.status}: ${failure.message}`;
  }
}

export function createAvailabilityBeat(config: AvailabilityBeatConfig): AvailabilityBeat {
  const { clock } = config;
  let lastGivenAt: Date | undefined;
  let failing: { readonly since: Date; readonly reported: boolean } | undefined;

  function current(): ResultAsync<Availability, StoreFailure> {
    return ResultAsync.combine(config.situations.map((situations) => situations())).map((found) =>
      availabilityOf(config.application, found.flat()),
    );
  }

  function afterSignalFailure(failure: AvailabilitySignalFailure): void {
    const now = clock.now();
    const since = failing?.since ?? now;
    const alreadyReported = failing?.reported ?? false;
    // A refusal is a configuration that will not fix itself: reported at once. Not answering
    // is reported only once it has lasted an hour; meanwhile, whoever watches the signal sees
    // it missing.
    const due = failure.kind === 'refused' || now.getTime() - since.getTime() >= LONG_FAILURE_MS;
    if (due && !alreadyReported)
      report(config.reporter, {
        kind: 'availability-signal-failing',
        failingSince: since,
        lastError: describeSignalFailure(failure),
      });
    failing = { since, reported: alreadyReported || due };
  }

  /**
   * The application's signal, called so that one that throws or rejects instead of returning a
   * failure fails like one that does not answer, and the runner goes on.
   */
  function callSignal(availability: Availability): ResultAsync<void, AvailabilitySignalFailure> {
    return ResultAsync.fromPromise(
      Promise.resolve().then(function signal() {
        return config.signal.signal(availability);
      }),
      function signalThrew(error): AvailabilitySignalFailure {
        return { kind: 'unreachable', message: `the signal failed: ${describeError(error)}` };
      },
    ).andThen(function signalAnswered(answer) {
      return answer;
    });
  }

  function give(availability: Availability): ResultAsync<void, AvailabilitySignalFailure> {
    return callSignal(availability).map(function signalGiven() {
      failing = undefined;
    });
  }

  function beat(): ResultAsync<void, StoreFailure> {
    const now = clock.now();
    if (
      lastGivenAt !== undefined &&
      now.getTime() - lastGivenAt.getTime() < AVAILABILITY_SIGNAL_EVERY_MS
    )
      return okAsync(undefined);
    return current().andThen((availability) => {
      lastGivenAt = now;
      return give(availability).orElse(function signalFailed(failure) {
        afterSignalFailure(failure);
        return okAsync(undefined);
      });
    });
  }

  return { beat, current, give };
}
