import type { JWTHeaderParameters, JWTPayload } from 'jose';

/**
 * How one authorization server issues machine-to-machine tokens: what the token request
 * carries to name the API, and how a token issued to an application differs from one
 * issued to a person.
 */
export interface TokenProfile {
  readonly name: string;
  /** Extra form parameters of the client credentials request that name the API to call. */
  tokenRequestParameters(audience: string): Record<string, string>;
  /** The client the token was issued to, or undefined when it was issued to a person. */
  applicationClientId(header: JWTHeaderParameters, payload: JWTPayload): string | undefined;
}

/**
 * RFC 9068: the token's `typ` is `at+jwt`, and a token obtained with client credentials
 * has the client itself as its `sub`.
 */
export const rfc9068Profile: TokenProfile = {
  name: 'rfc9068',
  tokenRequestParameters: (audience) => ({ resource: audience }),
  applicationClientId(header, payload) {
    const typ = header.typ?.toLowerCase();
    if (typ !== 'at+jwt' && typ !== 'application/at+jwt') return undefined;
    const clientId = payload['client_id'];
    return typeof clientId === 'string' && payload.sub === clientId ? clientId : undefined;
  },
};

/**
 * Auth0, whose access tokens do not follow RFC 9068: the API is named with `audience`,
 * the client is in `azp`, a client credentials token carries `gty: client-credentials`,
 * and its `sub` is `<client id>@clients`.
 */
export const auth0Profile: TokenProfile = {
  name: 'auth0',
  tokenRequestParameters: (audience) => ({ audience }),
  applicationClientId(_header, payload) {
    const clientId = payload['azp'];
    if (typeof clientId !== 'string') return undefined;
    if (payload['gty'] !== 'client-credentials') return undefined;
    return payload.sub === `${clientId}@clients` ? clientId : undefined;
  },
};
