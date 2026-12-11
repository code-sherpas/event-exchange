import { ResultAsync, okAsync } from 'neverthrow';
import type {
  Clock,
  FailureReporter,
  IdGenerator,
  LeaseGuard,
  LeaseStore,
  StoreFailure,
} from './ports.js';
import { LONG_FAILURE_MS } from './subscriptions.js';
import { noLeaseRequired, randomIds, systemClock } from './defaults.js';
import { report } from './reporting.js';
import { describeError } from './foreign-errors.js';

/**
 * The runner delivers (in a publisher) and processes (in a subscriber) inside the
 * application's own process. A lease in the database lets one instance at a time run,
 * so an application with several instances never delivers or processes twice at once.
 */

export type RunnerStep = (lease: LeaseGuard) => ResultAsync<unknown, StoreFailure>;

export interface PeriodicJob {
  /** Unique within the application: the database remembers when it last ran. */
  readonly name: string;
  readonly everyMs: number;
  readonly run: RunnerStep;
}

export interface RunnerConfig {
  readonly role: 'publisher' | 'subscriber';
  readonly leases: LeaseStore;
  readonly steps: readonly RunnerStep[];
  readonly periodicJobs?: readonly PeriodicJob[];
  readonly reporter: FailureReporter;
  readonly clock?: Clock;
  readonly ids?: IdGenerator;
  /** How often it looks for work; it also wakes up when its own instance records or receives. */
  readonly intervalMs?: number;
  readonly leaseMs?: number;
  /**
   * The leases a pass needs, all of them: `event-exchange-<role>` when left out. An application
   * that publishes and subscribes gives both runners both leases and the same `holder`, so its
   * two runners always run in the same instance — the one that signals its availability.
   * They are taken in the order given, so two instances never hold one each.
   */
  readonly leaseNames?: readonly string[];
  /** Who holds the leases: a new id when left out. */
  readonly holder?: string;
  /**
   * The application's availability signal, given by this runner only while it holds the lease:
   * at the start of each pass, and each time a long pass checks the lease — before each batch,
   * page or event — so a pass that lasts longer than a heartbeat's grace, such as a large
   * initial copy, does not silence it. It decides itself how often it actually signals.
   */
  readonly signal?: () => ResultAsync<void, StoreFailure>;
}

export interface Runner {
  start(): void;
  /** Stops after the pass in course, and hands the lease back. */
  stop(): Promise<void>;
  /** Stops after the pass in course, and keeps the lease: for runners that share one. */
  halt(): Promise<void>;
  /** Hands the leases back. */
  release(): Promise<void>;
  /** Looks for work now, rather than at the next interval. */
  wake(): void;
  /** One pass, for tests and the command line: whether this instance held the lease. */
  tick(): ResultAsync<boolean, StoreFailure>;
}

const DEFAULT_INTERVAL_MS = 1000;
const DEFAULT_LEASE_MS = 30_000;
const WAKE_DELAY_MS = 20;

export function createRunner(config: RunnerConfig): Runner {
  const clock = config.clock ?? systemClock;
  const holder = config.holder ?? (config.ids ?? randomIds).uuid();
  const intervalMs = config.intervalMs ?? DEFAULT_INTERVAL_MS;
  const leaseMs = config.leaseMs ?? DEFAULT_LEASE_MS;
  const leaseName = `event-exchange-${config.role}`;
  const leaseNames = config.leaseNames ?? [leaseName];

  /**
   * Takes or renews every lease, in order. Missing one means this instance does not run: the
   * ones it took in this attempt are handed back, so the instance that has the first one can
   * take the rest.
   */
  function acquireAll(now: Date): ResultAsync<boolean, StoreFailure> {
    const until = new Date(now.getTime() + leaseMs);
    return leaseNames
      .reduce<ResultAsync<boolean, StoreFailure>>(function andTheNextLease(previous, name) {
        return previous.andThen(function takeItIfStillRunning(held) {
          return held ? config.leases.acquire(name, holder, until, now) : okAsync(false);
        });
      }, okAsync(true))
      .andThen((held) =>
        held || leaseNames.length === 1 ? okAsync(held) : releaseAll().map(() => held),
      );
  }

  function releaseAll(): ResultAsync<void, StoreFailure> {
    return ResultAsync.combine(leaseNames.map((name) => config.leases.release(name, holder))).map(
      () => undefined,
    );
  }
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let inFlight: Promise<unknown> = Promise.resolve();
  let failingSince: Date | undefined;
  let longFailureReported = false;

  function runSequentially(
    steps: readonly RunnerStep[],
    lease: LeaseGuard,
  ): ResultAsync<void, StoreFailure> {
    return steps.reduce<ResultAsync<void, StoreFailure>>(
      (previous, step) => previous.andThen(() => step(lease).map(() => undefined)),
      okAsync(undefined),
    );
  }

  function runPeriodicJobs(): ResultAsync<void, StoreFailure> {
    const now = clock.now();
    return (config.periodicJobs ?? []).reduce<ResultAsync<void, StoreFailure>>(
      (previous, job) =>
        previous.andThen(() =>
          config.leases
            .claimPeriodicJob(
              `${leaseName}:${job.name}`,
              now,
              new Date(now.getTime() - job.everyMs),
            )
            .andThen((claimed) =>
              claimed ? job.run(noLeaseRequired).map(() => undefined) : okAsync(undefined),
            ),
        ),
      okAsync(undefined),
    );
  }

  /**
   * The lease of this pass: renewed when a third of it has gone by, so a pass that lasts
   * longer than the lease keeps it while it works, and stops the moment it has lost it.
   */
  function leaseGuard(acquiredAt: Date): LeaseGuard {
    let renewedAt = acquiredAt;
    return {
      stillHeld() {
        const now = clock.now();
        const held =
          now.getTime() - renewedAt.getTime() < leaseMs / 3
            ? okAsync<boolean, StoreFailure>(true)
            : acquireAll(now).map(function renewed(stillOurs) {
                if (stillOurs) renewedAt = now;
                return stillOurs;
              });
        return held.andThen(signalWhileHeld);
      },
    };
  }

  /**
   * Signals in the middle of a pass. The store failing there is left to the pass itself, which
   * meets it at its next step: the lease is still held either way.
   */
  function signalWhileHeld(held: boolean): ResultAsync<boolean, StoreFailure> {
    if (!held || config.signal === undefined) return okAsync(held);
    return config
      .signal()
      .map(() => held)
      .orElse(function signalNotGiven() {
        return okAsync(held);
      });
  }

  const passSteps: readonly RunnerStep[] =
    config.signal === undefined ? config.steps : [config.signal, ...config.steps];

  function tick(): ResultAsync<boolean, StoreFailure> {
    const now = clock.now();
    return acquireAll(now)
      .andThen((held) =>
        held
          ? runSequentially(passSteps, leaseGuard(now))
              .andThen(runPeriodicJobs)
              .map(() => true)
          : okAsync(false),
      )
      .map((held) => {
        failingSince = undefined;
        longFailureReported = false;
        return held;
      })
      .mapErr((failure) => {
        // The database being unavailable is transient: the next pass tries again. Only an
        // hour of it is reported.
        const since = failingSince ?? clock.now();
        failingSince = since;
        if (!longFailureReported && clock.now().getTime() - since.getTime() >= LONG_FAILURE_MS) {
          longFailureReported = true;
          report(
            config.reporter,
            {
              kind: 'runner-failing-for-an-hour',
              role: config.role,
              failingSince: since,
              lastError: `the store failed to ${failure.operation}: ${describeError(failure.cause)}`,
            },
            { error: failure.cause },
          );
        }
        return failure;
      });
  }

  let ticking = false;
  let wakeRequested = false;

  function runTick(): void {
    timer = undefined;
    ticking = true;
    wakeRequested = false;
    inFlight = Promise.resolve(tick()).then(() => {
      ticking = false;
      // Something recorded or received during the pass: look again soon.
      schedule(wakeRequested ? WAKE_DELAY_MS : intervalMs);
    });
  }

  function schedule(delayMs: number): void {
    if (!running) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(runTick, delayMs);
    timer.unref?.();
  }

  async function halt(): Promise<void> {
    running = false;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    await inFlight;
  }

  return {
    start() {
      if (running) return;
      running = true;
      schedule(0);
    },
    async stop() {
      await halt();
      await releaseAll();
    },
    halt,
    async release() {
      await releaseAll();
    },
    wake() {
      if (ticking) wakeRequested = true;
      else schedule(WAKE_DELAY_MS);
    },
    tick,
  };
}
