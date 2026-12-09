import type { ResultAsync } from 'neverthrow';
import type { Prisma } from '@prisma/client';

/** The subscriber's business logic that keeps its copy of the people it receives. */
export type PeopleFailure =
  | { readonly kind: 'database-unavailable'; readonly message: string }
  | { readonly kind: 'invalid-person'; readonly message: string };

export declare function keepPerson(
  transaction: Prisma.TransactionClient,
  person: { readonly id: string; readonly email: string; readonly version: number },
): ResultAsync<void, PeopleFailure>;

export declare function forgetPerson(
  transaction: Prisma.TransactionClient,
  person: { readonly id: string; readonly version: number },
): ResultAsync<void, PeopleFailure>;
