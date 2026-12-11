import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/*
 * A heartbeat for tests, over real HTTP on a free port, that keeps an incident the way
 * Better Stack's heartbeats are documented to: `POST <url>/fail` opens one, or keeps it open,
 * and `GET <url>` resolves it. Better Stack's own behaviour is checked by hand against a real
 * heartbeat (`event-exchange test-alert`); this one checks what the library sends.
 */

export interface HeartbeatRequest {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

export interface TestHeartbeat {
  /** The heartbeat's URL, as an application is given it. */
  readonly url: string;
  readonly requests: HeartbeatRequest[];
  /** The text of the failure that opened the incident, while one is open. */
  readonly openIncident: string | undefined;
  readonly incidentsOpened: number;
  readonly incidentsResolved: number;
  close(): Promise<void>;
}

export async function startTestHeartbeat(): Promise<TestHeartbeat> {
  const requests: HeartbeatRequest[] = [];
  const state: { open: string | undefined; opened: number; resolved: number } = {
    open: undefined,
    opened: 0,
    resolved: 0,
  };
  const token = 'heartbeat-token';
  const server: Server = createServer(function heartbeat(request, response) {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', function received() {
      const path = new URL(request.url ?? '/', 'http://localhost').pathname;
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: request.method ?? '', path, body });
      if (path === `/api/v1/heartbeat/${token}` && request.method === 'GET') {
        if (state.open !== undefined) state.resolved += 1;
        state.open = undefined;
      } else if (path === `/api/v1/heartbeat/${token}/fail`) {
        if (state.open === undefined) state.opened += 1;
        state.open = body;
      } else {
        response.writeHead(404).end('not found');
        return;
      }
      response.writeHead(200).end('OK');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/api/v1/heartbeat/${token}`,
    requests,
    get openIncident() {
      return state.open;
    },
    get incidentsOpened() {
      return state.opened;
    },
    get incidentsResolved() {
      return state.resolved;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
