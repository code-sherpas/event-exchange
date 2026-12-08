import { ResultAsync, errAsync, okAsync } from 'neverthrow';

/**
 * The authorization server's metadata, discovered as RFC 8414 says, and from the OpenID
 * Connect path when the server only serves that one, as Auth0 does.
 */
export interface AuthorizationServerMetadata {
  readonly issuer: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
}

export type DiscoveryFailure = { readonly kind: 'discovery-failed'; readonly message: string };

/** Issuers compare without a trailing slash: Auth0's carries one. */
export function sameIssuer(left: string, right: string): boolean {
  return left.replace(/\/+$/, '') === right.replace(/\/+$/, '');
}

function wellKnownUrls(issuer: string): string[] {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, '');
  return [
    // RFC 8414 §3: the well-known segment goes between the host and the issuer's path.
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${url.origin}${path}/.well-known/openid-configuration`,
  ];
}

function fetchMetadata(
  doFetch: typeof fetch,
  url: string,
  timeoutMs: number,
): ResultAsync<Record<string, unknown> | undefined, DiscoveryFailure> {
  return ResultAsync.fromPromise(
    (async () => {
      const response = await doFetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 404) return undefined;
      if (!response.ok) throw new Error(`${url} answered ${response.status}`);
      return (await response.json()) as Record<string, unknown>;
    })(),
    (error) => ({
      kind: 'discovery-failed' as const,
      message: error instanceof Error ? error.message : String(error),
    }),
  );
}

export function discover(
  issuer: string,
  doFetch: typeof fetch,
  timeoutMs: number,
): ResultAsync<AuthorizationServerMetadata, DiscoveryFailure> {
  const [rfc8414, openIdConnect] = wellKnownUrls(issuer) as [string, string];
  return fetchMetadata(doFetch, rfc8414, timeoutMs)
    .andThen((found) =>
      found === undefined ? fetchMetadata(doFetch, openIdConnect, timeoutMs) : okAsync(found),
    )
    .andThen((metadata): ResultAsync<AuthorizationServerMetadata, DiscoveryFailure> => {
      if (metadata === undefined)
        return errAsync({
          kind: 'discovery-failed',
          message: `${issuer} publishes no authorization server metadata`,
        });
      const { issuer: published, token_endpoint, jwks_uri } = metadata;
      if (typeof published !== 'string' || !sameIssuer(published, issuer))
        return errAsync({
          kind: 'discovery-failed',
          message: `the metadata names another issuer: ${String(published)}`,
        });
      if (typeof token_endpoint !== 'string' || typeof jwks_uri !== 'string')
        return errAsync({
          kind: 'discovery-failed',
          message: 'the metadata has no token endpoint or no keys',
        });
      return okAsync({ issuer: published, tokenEndpoint: token_endpoint, jwksUri: jwks_uri });
    });
}

/** Discovers once per process and keeps it; a failure is not kept, so the next call tries again. */
export function cachedDiscovery(issuer: string, doFetch: typeof fetch, timeoutMs: number) {
  let known: AuthorizationServerMetadata | undefined;
  return function discoverOnce(): ResultAsync<AuthorizationServerMetadata, DiscoveryFailure> {
    if (known !== undefined) return okAsync(known);
    return discover(issuer, doFetch, timeoutMs).map((metadata) => {
      known = metadata;
      return metadata;
    });
  };
}
