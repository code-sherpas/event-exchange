import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT, exportJWK, generateKeyPair, type JWK, type KeyLike } from 'jose';

/*
 * An authorization server for tests, over real HTTP on a free port: it publishes its
 * metadata and keys and issues client credentials tokens shaped like Auth0's, or like
 * RFC 9068's. It also mints any token a test needs to be refused.
 */

export interface TestClient {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface TestIssuer {
  readonly issuer: string;
  readonly tokenRequests: Array<Record<string, string>>;
  /** Whether it answers at all. */
  up: boolean;
  mint(options: {
    readonly audience: string;
    readonly payload: Record<string, unknown>;
    readonly expiresInSeconds?: number;
    readonly typ?: string;
    readonly signWith?: 'own-key' | 'stranger-key';
    readonly issuer?: string;
  }): Promise<string>;
  /** The claims of an application's token, as each profile shapes them. */
  applicationClaims(clientId: string): Record<string, unknown>;
  close(): Promise<void>;
}

export async function startTestIssuer(options: {
  readonly clients: readonly TestClient[];
  readonly profile: 'auth0' | 'rfc9068';
  /** Auth0 serves only the OpenID Connect path; an RFC 8414 server serves its own. */
  readonly metadataPath?: 'openid-configuration' | 'oauth-authorization-server';
  readonly tokenLifetimeSeconds?: number;
}): Promise<TestIssuer> {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const stranger = await generateKeyPair('RS256');
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
  const tokenRequests: Array<Record<string, string>> = [];
  const metadataPath =
    options.metadataPath ??
    (options.profile === 'auth0' ? 'openid-configuration' : 'oauth-authorization-server');
  let issuerUrl = '';

  const applicationClaims = (clientId: string): Record<string, unknown> =>
    options.profile === 'auth0'
      ? { sub: `${clientId}@clients`, azp: clientId, gty: 'client-credentials' }
      : { sub: clientId, client_id: clientId };

  async function mint(mintOptions: Parameters<TestIssuer['mint']>[0]): Promise<string> {
    const key: KeyLike = mintOptions.signWith === 'stranger-key' ? stranger.privateKey : privateKey;
    const typ = mintOptions.typ ?? (options.profile === 'rfc9068' ? 'at+jwt' : 'JWT');
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT(mintOptions.payload)
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key', typ })
      .setIssuer(mintOptions.issuer ?? issuerUrl)
      .setAudience(mintOptions.audience)
      .setIssuedAt(now - 10)
      .setExpirationTime(now + (mintOptions.expiresInSeconds ?? 3600))
      .sign(key);
  }

  const state = { up: true };
  const server: Server = createServer((request, response) => {
    if (!state.up) {
      request.socket.destroy();
      return;
    }
    const url = new URL(request.url ?? '/', issuerUrl);
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (url.pathname === `/.well-known/${metadataPath}`)
      return send(200, {
        issuer: issuerUrl,
        token_endpoint: `${issuerUrl}oauth/token`,
        jwks_uri: `${issuerUrl}.well-known/jwks.json`,
      });
    if (url.pathname === '/.well-known/jwks.json') return send(200, { keys: [jwk] });
    if (url.pathname === '/oauth/token' && request.method === 'POST') {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk.toString()));
      request.on('end', () => {
        const form = Object.fromEntries(new URLSearchParams(body));
        tokenRequests.push(form);
        const client = options.clients.find(
          (candidate) => candidate.clientId === form['client_id'],
        );
        if (form['grant_type'] !== 'client_credentials')
          return send(400, { error: 'unsupported_grant_type' });
        if (client === undefined || client.clientSecret !== form['client_secret'])
          return send(401, { error: 'access_denied', error_description: 'Unauthorized' });
        const audience = form['audience'] ?? form['resource'];
        if (audience === undefined) return send(400, { error: 'invalid_request' });
        const lifetime = options.tokenLifetimeSeconds ?? 86_400;
        mint({
          audience,
          payload: applicationClaims(client.clientId),
          expiresInSeconds: lifetime,
        }).then((accessToken) =>
          send(200, { access_token: accessToken, token_type: 'Bearer', expires_in: lifetime }),
        );
      });
      return;
    }
    send(404, { error: 'not_found' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  issuerUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

  return {
    issuer: issuerUrl,
    tokenRequests,
    get up() {
      return state.up;
    },
    set up(value: boolean) {
      state.up = value;
    },
    mint,
    applicationClaims,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
