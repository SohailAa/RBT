#!/bin/sh
set -eu
: "${EBA_SQL_CONNECTION_NAME:?Cloud SQL connection name is required}"
: "${DATABASE_URL:?Migration DATABASE_URL is required}"
/usr/local/bin/cloud-sql-proxy --private-ip --address=127.0.0.1 --port=5432 \
  --health-check --http-address=127.0.0.1 --http-port=9090 "$EBA_SQL_CONNECTION_NAME" &
proxy_pid=$!
cleanup() {
  kill "$proxy_pid" 2>/dev/null || true
  wait "$proxy_pid" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
node -e '
  const origin = new URL(process.env.DATABASE_URL);
  if (origin.hostname !== "127.0.0.1" || origin.port !== "5432" || origin.search || origin.hash) process.exit(2);
  (async () => {
    for (let attempt = 0; attempt < 25; attempt++) {
      try {
        const response = await fetch("http://127.0.0.1:9090/readiness", { signal: AbortSignal.timeout(1000) });
        if (response.ok) return;
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    process.exitCode = 1;
  })();
'
node scripts/migrate-postgres.js
