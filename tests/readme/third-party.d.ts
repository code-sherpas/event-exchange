/*
 * What the README's examples import from outside this repository, declared with the
 * signatures they use: Prisma's client as Prisma 7 generates it, and the events package a
 * publisher releases. The README test compiles against these.
 */

declare module '@prisma/client' {
  export interface User {
    id: string;
    email: string;
    version: number;
  }
  export namespace Prisma {
    type TransactionIsolationLevel =
      'ReadUncommitted' | 'ReadCommitted' | 'RepeatableRead' | 'Serializable';
    interface UserDelegate {
      findMany(args: {
        where?: { id?: { gt?: string } };
        orderBy?: { id?: 'asc' | 'desc' };
        take?: number;
      }): Promise<User[]>;
    }
    interface TransactionClient {
      $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
      $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
      readonly user: UserDelegate;
    }
  }
  export class PrismaClient implements Prisma.TransactionClient {
    $transaction<R>(
      work: (transaction: Prisma.TransactionClient) => Promise<R>,
      options?: { isolationLevel?: Prisma.TransactionIsolationLevel },
    ): Promise<R>;
    $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
    $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
    readonly user: Prisma.UserDelegate;
  }
}

declare module '@code-sherpas/identity-web-service-events' {
  import type { StandardSchemaV1 } from '@code-sherpas/event-exchange';

  export interface UserChangedV1 {
    readonly id: string;
    readonly email: string;
  }
  export interface UserDeletedV1 {
    readonly id: string;
    readonly version: number;
  }
  export const userChangedV1: StandardSchemaV1<unknown, UserChangedV1>;
  export const userDeletedV1: StandardSchemaV1<unknown, UserDeletedV1>;
}

declare module '@code-sherpas/billing-web-service-events' {
  import type { StandardSchemaV1 } from '@code-sherpas/event-exchange';

  export interface InvoiceIssuedV1 {
    readonly id: string;
    readonly dueOn: string;
  }
  export const invoiceIssuedV1: StandardSchemaV1<unknown, InvoiceIssuedV1>;
}
