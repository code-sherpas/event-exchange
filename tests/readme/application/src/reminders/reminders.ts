import type { ResultAsync } from 'neverthrow';
import type { Prisma } from '@prisma/client';

/** The subscriber's business logic that reacts to an invoice being issued. */
export type RemindersFailure =
  | { readonly kind: 'database-unavailable'; readonly message: string }
  | { readonly kind: 'invalid-invoice'; readonly message: string };

export declare function scheduleReminder(
  transaction: Prisma.TransactionClient,
  invoice: { readonly id: string; readonly dueOn: string; readonly issuedAt: Date },
): ResultAsync<void, RemindersFailure>;
