import { randomUUID } from 'node:crypto';
import { okAsync } from 'neverthrow';
import type { Clock, IdGenerator, LeaseGuard } from './ports.js';

/** The clock and ids used when the application hands in none; tests hand in their own. */
export const systemClock: Clock = { now: () => new Date() };

export const randomIds: IdGenerator = { uuid: () => randomUUID() };

/** For a pass run outside the runner — a test, the command line — where no lease applies. */
export const noLeaseRequired: LeaseGuard = { stillHeld: () => okAsync(true) };
