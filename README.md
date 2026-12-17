# failover_test

Failover demo consumption endpoint. It accepts POSTs from the Mark43 QA button and the failover form, checks the `Api-Key` header, and logs the payload.

## Railway setup

- Start command: `npm start` (runs `node server.js`). No build step.
- Variables:
  - `FAILOVER_API_KEY`: required. Requests are refused with 500 if it is unset, and 401 if the `Api-Key` header doesn't match.
  - `ALLOWED_ORIGIN`: optional. The one browser origin allowed to call the endpoint directly (CORS). Demo only.
  - `DATA_FILE`: optional path to append each payload as JSONL. Railway's filesystem is ephemeral, so use this only for quick checks.
- Health check: `GET /health` returns `{"ok":true}`.

## Local test

    FAILOVER_API_KEY=test-key PORT=3000 node server.js
    curl -X POST localhost:3000/ -H 'Api-Key: test-key' -H 'Content-Type: application/json' -d '{"reportId":1,"aws_down":0}'
