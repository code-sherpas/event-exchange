/**
 * The routes hang from each application's base URL — its origin and an optional prefix
 * — and carry the protocol's version. They are the same in every application.
 */
export const PROTOCOL_VERSION = 'v1';

export const routes = {
  /** Publisher: POST to subscribe. */
  subscriptions: `/${PROTOCOL_VERSION}/subscriptions`,
  /** Publisher: DELETE to unsubscribe. */
  subscription: (id: string) => `/${PROTOCOL_VERSION}/subscriptions/${encodeURIComponent(id)}`,
  /** Publisher: GET a page of the initial copy. */
  dump: (id: string) => `/${PROTOCOL_VERSION}/subscriptions/${encodeURIComponent(id)}/dump`,
  /** Publisher: POST once the initial copy is taken. */
  activate: (id: string) => `/${PROTOCOL_VERSION}/subscriptions/${encodeURIComponent(id)}/activate`,
  /** Subscriber: POST a batch of events. */
  deliveries: `/${PROTOCOL_VERSION}/deliveries`,
} as const;

/** Joins a base URL and a route without doubling or dropping the slash between them. */
export function joinUrl(baseUrl: string, route: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${route}`;
}

export interface ErrorBody {
  readonly error: { readonly code: string; readonly message: string };
}
