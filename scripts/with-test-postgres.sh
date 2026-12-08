#!/usr/bin/env bash
# Runs a command against a Postgres of its own: started here, on a port the kernel
# assigns, under a name unique to this run, and removed when the command ends whatever
# happens. In CI, where a service container is already up, set
# EVENT_EXCHANGE_TEST_DATABASE_URL and nothing is started.
set -euo pipefail
if [ -n "${EVENT_EXCHANGE_TEST_DATABASE_URL:-}" ]; then exec "$@"; fi

name="event-exchange-test-postgres-$$-$RANDOM"
docker run -d --rm --name "$name" -e POSTGRES_PASSWORD=test -p 127.0.0.1::5432 postgres:16-alpine >/dev/null
trap 'docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
port=$(docker port "$name" 5432/tcp | head -1 | sed 's/.*://')
for _ in $(seq 1 60); do
  if docker exec "$name" pg_isready -U postgres -h 127.0.0.1 >/dev/null 2>&1; then break; fi
  sleep 0.5
done
export EVENT_EXCHANGE_TEST_DATABASE_URL="postgresql://postgres:test@127.0.0.1:${port}/postgres"
"$@"
