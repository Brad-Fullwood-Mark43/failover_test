# failover_test

Failover demo consumption endpoint. It accepts POSTs from the Mark43 QA button (through the partnerships proxy), checks the `Api-Key` header, logs the payload, and stores it in Postgres.

## Railway setup

- Start command: `npm start` (runs `node server.js`). No build step.
- Add a Postgres plugin to the service. Railway sets `DATABASE_URL` for you; confirm it is present in the service variables.
- Variables:
  - `FAILOVER_API_KEY`: required. Requests are refused with 500 if it is unset, and 401 if the `Api-Key` header doesn't match.
  - `DATABASE_URL`: Postgres connection string. The table `failover_submissions` is created on startup. If it is unset, submissions are logged but not stored.
  - `DATABASE_SSL`: optional. Set to `false` to turn off TLS for a local Postgres.
  - `ALLOWED_ORIGIN`: optional. The one browser origin allowed to call the endpoint directly (CORS). Demo only.
  - `DATA_FILE`: optional. Also append each payload as JSONL. Railway's filesystem is ephemeral, so use this only for quick checks.
- Health check: `GET /health` returns `{"ok":true,"storage":"postgres"}` (or `"none"` without `DATABASE_URL`).

## Routes

- `POST /`: store one submission. Requires `Api-Key`. Returns `{"received":true,"stored":true,"id":...,"receivedAt":...}`.
- `GET /submissions`: the 50 most recent stored submissions (without the full payload). Requires `Api-Key`.
- `GET /health`: liveness and storage status. No auth.

## Local test

No database (logs only):

    FAILOVER_API_KEY=test-key PORT=3000 node server.js
    curl -X POST localhost:3000/ -H 'Api-Key: test-key' -H 'Content-Type: application/json' -d '{"reportId":1,"aws_down":0}'

With a local Postgres:

    DATABASE_URL=postgres://user:pass@localhost:5432/failover DATABASE_SSL=false FAILOVER_API_KEY=test-key node server.js
    curl localhost:3000/submissions -H 'Api-Key: test-key'
