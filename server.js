// Failover demo: consumption endpoint with storage.
//
// Each POST from the Mark43 QA button (via the partnerships proxy) is logged and
// stored in Postgres. Storage is the Railway Postgres service, set through
// DATABASE_URL. If DATABASE_URL is not set, the endpoint still accepts and logs
// payloads but does not store them, and says so in /health.
//
// Auth: the caller must send the header `Api-Key` matching FAILOVER_API_KEY.
// If FAILOVER_API_KEY is not set, every request is refused with 500 so a
// missing secret is visible instead of silently open.
//
// Routes:
//   POST /          store one submission (auth required)
//   GET  /submissions  list the most recent stored submissions (auth required)
//   GET  /health    liveness plus storage status (no auth)

const http = require('http');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.FAILOVER_API_KEY || '';
const DATABASE_URL = process.env.DATABASE_URL || '';
// Browser origin allowed to call this endpoint directly. Demo only; the proxy path does not need it.
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '';
const MAX_BODY_BYTES = 1_000_000;

const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false },
    })
  : null;

const CREATE_TABLE = `
  CREATE TABLE IF NOT EXISTS failover_submissions (
    id                      BIGSERIAL PRIMARY KEY,
    received_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
    report_id               BIGINT,
    reporting_event_number  TEXT,
    form_id                 TEXT,
    form_version            INTEGER,
    form_submission_id      TEXT,
    aws_down                INTEGER,
    incident_date_time      TIMESTAMPTZ,
    officer_name            TEXT,
    payload                 JSONB NOT NULL
  )`;

async function initStorage() {
  if (!pool) {
    console.warn('DATABASE_URL is not set; submissions will be logged but not stored');
    return;
  }
  await pool.query(CREATE_TABLE);
  console.log('storage ready: failover_submissions');
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

// Pull the fields we want as columns from the submission. The full body is always kept in payload.
function columnsFrom(body) {
  const sub = (body && body.submission) || {};
  const meta = sub.m43FormMetadata || {};
  const toInt = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.trunc(Number(v)) : null);
  const toTs = (v) => {
    const d = v ? new Date(v) : null;
    return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
  };
  return {
    report_id: toInt(body && body.reportId),
    reporting_event_number: sub.reportingEventNumber ?? null,
    form_id: meta.m43FormId ?? null,
    form_version: toInt(meta.m43FormVersion),
    form_submission_id: meta.m43FormSubmissionId ?? null,
    aws_down: toInt(body && body.aws_down),
    incident_date_time: toTs(sub.incidentDateTime),
    officer_name: sub.officerName ?? null,
  };
}

async function storeSubmission(body) {
  const c = columnsFrom(body);
  const { rows } = await pool.query(
    `INSERT INTO failover_submissions
       (report_id, reporting_event_number, form_id, form_version, form_submission_id,
        aws_down, incident_date_time, officer_name, payload)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING id, received_at`,
    [
      c.report_id,
      c.reporting_event_number,
      c.form_id,
      c.form_version,
      c.form_submission_id,
      c.aws_down,
      c.incident_date_time,
      c.officer_name,
      JSON.stringify(body),
    ]
  );
  return rows[0];
}

function checkAuth(req, res) {
  if (!API_KEY) {
    console.error('FAILOVER_API_KEY is not set; refusing request');
    send(res, 500, { error: 'server not configured' });
    return false;
  }
  if (req.headers['api-key'] !== API_KEY) {
    send(res, 401, { error: 'invalid Api-Key' });
    return false;
  }
  return true;
}

const server = http.createServer(async (req, res) => {
  try {
    if (ALLOWED_ORIGIN && req.headers.origin === ALLOWED_ORIGIN) {
      res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Api-Key, Content-Type');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    if (req.url === '/health' && req.method === 'GET') {
      return send(res, 200, { ok: true, storage: pool ? 'postgres' : 'none' });
    }

    if (req.url === '/submissions' && req.method === 'GET') {
      if (!checkAuth(req, res)) return;
      if (!pool) return send(res, 503, { error: 'DATABASE_URL is not set' });
      const { rows } = await pool.query(
        `SELECT id, received_at, report_id, reporting_event_number, form_id, form_version,
                form_submission_id, aws_down, incident_date_time, officer_name
           FROM failover_submissions ORDER BY id DESC LIMIT 50`
      );
      return send(res, 200, { submissions: rows });
    }

    if (req.method !== 'POST' || req.url !== '/') {
      return send(res, 405, { error: 'POST / only' });
    }
    if (!checkAuth(req, res)) return;

    let raw;
    try {
      raw = await readBody(req);
    } catch (err) {
      return send(res, 413, { error: err.message });
    }

    let body;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      return send(res, 400, { error: 'body must be JSON' });
    }

    console.log(JSON.stringify({ receivedAt: new Date().toISOString(), origin: req.headers.origin, body }, null, 2));

    if (!pool) {
      return send(res, 200, { received: true, stored: false, receivedAt: new Date().toISOString() });
    }

    const row = await storeSubmission(body);
    return send(res, 200, {
      received: true,
      stored: true,
      id: Number(row.id),
      receivedAt: row.received_at,
    });
  } catch (err) {
    console.error('request failed:', err);
    if (!res.headersSent) send(res, 500, { error: 'internal error' });
  }
});

initStorage()
  .catch((err) => {
    console.error('storage init failed:', err.message);
    process.exit(1);
  })
  .then(() => {
    server.listen(PORT, () => console.log(`failover endpoint listening on :${PORT}`));
  });
