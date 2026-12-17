// Failover demo: consumption endpoint with storage, plus a fallback capture page.
//
// Two ways in, one table:
//   1. POST /         the Mark43 QA button, via the partnerships proxy (capture_source = 'button_proxy')
//   2. GET  /capture  a fallback form hosted here, for when AWS is down (capture_source = 'railway_form', aws_down = 1)
//
// Storage is Postgres via DATABASE_URL. If it is not set, submissions are logged but not stored.
//
// Auth: API routes need the header `Api-Key` matching FAILOVER_API_KEY. If that variable is not
// set, API routes are refused with 500 so a missing secret is visible instead of silently open.
// POST /capture takes no key: the page holds no secret and only same-site requests are accepted.
//
// Routes:
//   GET  /capture       fallback capture page (no key)
//   POST /capture       store one failover capture (no key; same-site requests only)
//   POST /              store one button submission (auth required)
//   GET  /submissions   the 50 most recent stored rows (auth required)
//   GET  /health        liveness plus storage status (no auth)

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
    capture_source          TEXT,
    aws_status              TEXT,
    report_id               BIGINT,
    reporting_event_number  TEXT,
    form_id                 TEXT,
    form_version            INTEGER,
    form_submission_id      TEXT,
    aws_down                INTEGER,
    incident_date_time      TIMESTAMPTZ,
    officer_name            TEXT,
    usage_frequency         TEXT,
    usage_purpose           TEXT,
    usage_feedback          TEXT,
    payload                 JSONB NOT NULL
  )`;

// Tables created before a column existed do not get it from CREATE TABLE, so add any missing ones.
const ADD_COLUMNS = [
  'capture_source TEXT',
  'aws_status TEXT',
  'usage_frequency TEXT',
  'usage_purpose TEXT',
  'usage_feedback TEXT',
];

async function initStorage() {
  if (!pool) {
    console.warn('DATABASE_URL is not set; submissions will be logged but not stored');
    return;
  }
  await pool.query(CREATE_TABLE);
  for (const col of ADD_COLUMNS) {
    await pool.query(`ALTER TABLE failover_submissions ADD COLUMN IF NOT EXISTS ${col}`);
  }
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

// Pull the fields we want as columns. The full body is always kept in payload.
function columnsFrom(body) {
  const sub = (body && body.submission) || {};
  const meta = sub.m43FormMetadata || {};
  const toInt = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.trunc(Number(v)) : null);
  const toTs = (v) => {
    const d = v ? new Date(v) : null;
    return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
  };
  return {
    capture_source: (body && body.capture_source) || 'button_proxy',
    report_id: toInt(body && body.reportId),
    reporting_event_number: sub.reportingEventNumber ?? null,
    form_id: meta.m43FormId ?? null,
    form_version: toInt(meta.m43FormVersion),
    form_submission_id: meta.m43FormSubmissionId ?? null,
    aws_down: toInt(body && body.aws_down),
    aws_status: toInt(body && body.aws_down) === null ? null : toInt(body.aws_down) === 1 ? 'down' : 'up',
    incident_date_time: toTs(sub.incidentDateTime),
    officer_name: sub.officerName ?? null,
    usage_frequency: sub.usageFrequency ?? null,
    usage_purpose: sub.usagePurpose ?? null,
    usage_feedback: sub.usageFeedback ?? null,
  };
}

async function storeSubmission(body) {
  const c = columnsFrom(body);
  const { rows } = await pool.query(
    `INSERT INTO failover_submissions
       (capture_source, aws_status, report_id, reporting_event_number, form_id, form_version, form_submission_id,
        aws_down, incident_date_time, officer_name, usage_frequency, usage_purpose, usage_feedback, payload)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     RETURNING id, received_at`,
    [
      c.capture_source,
      c.aws_status,
      c.report_id,
      c.reporting_event_number,
      c.form_id,
      c.form_version,
      c.form_submission_id,
      c.aws_down,
      c.incident_date_time,
      c.officer_name,
      c.usage_frequency,
      c.usage_purpose,
      c.usage_feedback,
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

// Fallback capture page. Holds no secret. POST /capture needs no key: it only accepts requests
// whose Origin is this same host (the page itself), and the server writes the record.
const CAPTURE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Failover capture (AWS down)</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 640px; margin: 2rem auto; padding: 0 1rem; color: #222; }
  label { display: block; margin-top: 1rem; font-weight: 600; }
  input, select, textarea { width: 100%; padding: .5rem; font: inherit; box-sizing: border-box; margin-top: .25rem; }
  button { margin-top: 1.5rem; padding: .6rem 1.2rem; font: inherit; }
  .banner { background: #fff4e5; border: 1px solid #f0a040; padding: .75rem; border-radius: 4px; }
  #result { margin-top: 1rem; white-space: pre-wrap; font-family: ui-monospace, monospace; font-size: .9rem; }
</style>
</head>
<body>
<h1>Failover capture</h1>
<p class="banner">AWS is down. This saves the report to the failover database instead. It is marked as a failover capture.</p>
<form id="f">
  <label>Date and time of incident <input name="incidentDateTime" type="datetime-local"></label>
  <label>Officer name <input name="officerName"></label>
  <label>How often do you use this system?
    <select name="usageFrequency" required>
      <option value="">Select...</option>
      <option value="daily">Daily</option>
      <option value="weekly">Weekly</option>
      <option value="monthly">Monthly</option>
      <option value="rarely">Rarely</option>
    </select>
  </label>
  <label>What do you use it for most?
    <select name="usagePurpose" required>
      <option value="">Select...</option>
      <option value="reports">Reports</option>
      <option value="searches">Searches</option>
      <option value="case_updates">Case updates</option>
      <option value="other">Other</option>
    </select>
  </label>
  <label>Anything you would change about it? <textarea name="usageFeedback" rows="4"></textarea></label>
  <button type="submit">Save failover capture</button>
</form>
<div id="result"></div>
<script>
  document.getElementById('f').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const body = {};
    for (const [k, v] of fd.entries()) if (v !== '') body[k] = v;
    const out = document.getElementById('result');
    out.textContent = 'Saving...';
    try {
      const r = await fetch('/capture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      out.textContent = r.status + ' ' + (await r.text());
    } catch (err) {
      out.textContent = 'Request failed: ' + err.message;
    }
  });
</script>
</body>
</html>`;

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

    if (req.url === '/capture' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(CAPTURE_PAGE);
    }

    if (req.url === '/submissions' && req.method === 'GET') {
      if (!checkAuth(req, res)) return;
      if (!pool) return send(res, 503, { error: 'DATABASE_URL is not set' });
      const { rows } = await pool.query(
        `SELECT id, received_at, capture_source, aws_status, report_id, reporting_event_number, form_id,
                form_version, form_submission_id, aws_down, incident_date_time, officer_name,
                usage_frequency, usage_purpose, usage_feedback
           FROM failover_submissions ORDER BY id DESC LIMIT 50`
      );
      return send(res, 200, { submissions: rows });
    }

    // Both POST routes share the same read, auth and store steps.
    const isButton = req.method === 'POST' && req.url === '/';
    const isCapture = req.method === 'POST' && req.url === '/capture';
    if (!isButton && !isCapture) {
      return send(res, 405, { error: 'POST / or POST /capture only' });
    }
    if (isCapture) {
      // Same-site check instead of a key: the page holds no secret, so only a request from this host is accepted.
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) {
        return send(res, 403, { error: 'cross-site request refused' });
      }
    } else if (!checkAuth(req, res)) {
      return;
    }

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

    if (isCapture) {
      // The fallback page sends the flat form fields. Wrap them in the same shape the button uses.
      // The page has no report ID field. The server makes the reference, so drop anything the client sent for it.
      const { reportId, reportingEventNumber, ...fields } = body || {};
      body = {
        reportId: null,
        aws_down: 1,
        capture_source: 'railway_form',
        submission: {
          ...fields,
          reportingEventNumber: `FAILOVER-${Date.now().toString(36).toUpperCase()}`,
        },
      };
    }

    console.log(JSON.stringify({ receivedAt: new Date().toISOString(), path: req.url, origin: req.headers.origin, body }, null, 2));

    if (!pool) {
      return send(res, 200, { received: true, stored: false, receivedAt: new Date().toISOString() });
    }

    const row = await storeSubmission(body);
    return send(res, 200, {
      received: true,
      stored: true,
      id: Number(row.id),
      captureSource: body.capture_source || 'button_proxy',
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
