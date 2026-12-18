// Failover demo: consumption endpoint with storage, plus an installable fallback capture page.
//
// Two ways in, one table:
//   1. POST /         the Mark43 QA button, via the partnerships proxy (capture_source = 'button_proxy')
//   2. POST /capture  the fallback capture page (capture_source = 'railway_form'; aws_down from the page)
//
// Storage is Postgres via DATABASE_URL. If it is not set, submissions are logged but not stored.
//
// Demo only: Railway stands in for the on-prem store, and all data is dummy data.
//
// Auth: POST / and GET /submissions need the header `Api-Key` matching FAILOVER_API_KEY. If that
// variable is not set, those routes are refused with 500. The capture page holds no secret;
// POST /capture and POST /mode take no key and accept only same-site requests (the page itself).
//
// Routes:
//   GET  /capture              installable capture page (works offline after the first load)
//   GET  /sw.js               service worker (caches the capture page shell)
//   GET  /manifest.webmanifest app manifest
//   GET  /icon.svg            app icon
//   GET  /mode                current demo mode: 'outage' or 'normal'
//   POST /mode                set demo mode (same-site only)
//   POST /capture             store one capture from the page (same-site only)
//   POST /                    store one button submission (Api-Key)
//   GET  /submissions         the 50 most recent rows (Api-Key)
//   GET  /health              liveness and storage status (no auth)

const http = require('http');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.FAILOVER_API_KEY || '';
const DATABASE_URL = process.env.DATABASE_URL || '';
// Browser origin allowed to call this endpoint directly. Demo only; the proxy path does not need it.
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '';
const MAX_BODY_BYTES = 1_000_000;

// Demo mode shown on the capture page. Held in memory, so it resets when the service restarts.
const MODES = ['outage', 'normal'];
let demoMode = 'outage';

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

function sendText(res, status, contentType, text) {
  res.writeHead(status, { 'Content-Type': contentType });
  res.end(text);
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

// True when the request came from this host (or has no Origin, as curl does not send one).
function isSameSite(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  // ALLOWED_ORIGIN is the RMS page that the demo banner runs on.
  if (ALLOWED_ORIGIN && origin === ALLOWED_ORIGIN) return true;
  return new URL(origin).host === req.headers.host;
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
  const awsDown = toInt(body && body.aws_down);
  return {
    capture_source: (body && body.capture_source) || 'button_proxy',
    report_id: toInt(body && body.reportId),
    reporting_event_number: sub.reportingEventNumber ?? null,
    form_id: meta.m43FormId ?? null,
    form_version: toInt(meta.m43FormVersion),
    form_submission_id: meta.m43FormSubmissionId ?? null,
    aws_down: awsDown,
    aws_status: awsDown === null ? null : awsDown === 1 ? 'down' : 'up',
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

// ---------------------------------------------------------------------------
// Installable capture page. One document, no external assets. A service worker
// caches it, so it opens with no network. Saves that fail (no connection) are
// kept on the device in IndexedDB and sent when the connection comes back.
// ---------------------------------------------------------------------------

const CAPTURE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#f0a040">
<title>Report capture (demo)</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<style>
  body { font-family: system-ui, sans-serif; max-width: 640px; margin: 2rem auto; padding: 0 1rem; color: #222; }
  label { display: block; margin-top: 1rem; font-weight: 600; }
  input, select, textarea { width: 100%; padding: .5rem; font: inherit; box-sizing: border-box; margin-top: .25rem; }
  button { margin-top: 1rem; padding: .6rem 1.2rem; font: inherit; }
  .status { border: 1px solid #ccc; border-radius: 4px; padding: .5rem .75rem; margin-top: 1rem; }
  .status div { padding: .15rem 0; }
  .status .down { color: #b00020; font-weight: 600; }
  .status .up { color: #1b5e20; font-weight: 600; }
  #result, #pending { margin-top: 1rem; font-family: ui-monospace, monospace; font-size: .9rem; }
  #pending { color: #8a5a00; }
</style>
</head>
<body>
<h1>Report capture (demo)</h1>
<div class="status">
  <div id="internet">Internet: checking...</div>
  <div id="aws">Mark43 AWS: checking...</div>
  <div id="route"></div>
</div>
<button id="toggle" type="button">Demo: take AWS down</button>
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
  <button type="submit">Save</button>
</form>
<div id="normal" hidden>
  <p><strong>Mark43 is up.</strong> Enter this report in Mark43 RMS, which is the normal path.</p>
  <p><a id="rmsLink" href="#" target="_blank" rel="noopener">Open Mark43 RMS</a></p>
</div>
<div id="result"></div>
<div id="pending"></div>
<script>
(function () {
  var DB_NAME = 'failover-queue';
  var awsUp = false;
  var mode = 'outage';
  var form = document.getElementById('f');
  var result = document.getElementById('result');
  var pendingEl = document.getElementById('pending');
  var toggle = document.getElementById('toggle');
  var internetEl = document.getElementById('internet');
  var awsEl = document.getElementById('aws');
  var routeEl = document.getElementById('route');
  var normalEl = document.getElementById('normal');
  var formEl = document.getElementById('f');
  var RMS_URL = 'https://m43formstest.qa.mark43.io/rms/';
  document.getElementById('rmsLink').href = RMS_URL;

  function renderStatus() {
    var online = navigator.onLine;
    internetEl.innerHTML = online ? '<span class="up">Internet: connected</span>' : '<span class="down">Internet: no connection</span>';
    awsEl.innerHTML = awsUp ? '<span class="up">Mark43 AWS: available</span>' : '<span class="down">Mark43 AWS: DOWN (demo)</span>';
    // Diagram: AWS up is normal operation in Mark43 RMS. The app takes reports only in outage mode.
    formEl.hidden = awsUp;
    normalEl.hidden = !awsUp;
    if (awsUp) {
      routeEl.textContent = 'Normal operation: reports are entered in Mark43 RMS.';
    } else if (!online) {
      routeEl.textContent = 'Outage mode. Saves queue on this device until the connection returns.';
    } else {
      routeEl.textContent = 'Outage mode: reports go to the NYPD offline store (stand-in). Data keeps flowing.';
    }
    toggle.textContent = mode === 'outage' ? 'Demo: bring AWS back up' : 'Demo: take AWS down';
  }

  function checkAws() {
    return fetch('/aws/health')
      .then(function (r) { awsUp = r.ok; })
      .catch(function () { awsUp = false; })
      .then(renderStatus);
  }

  function postJson(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  }

  toggle.addEventListener('click', function () {
    var next = mode === 'outage' ? 'normal' : 'outage';
    postJson('/mode', { mode: next })
      .then(function (r) { return r.json(); })
      .then(function (j) { mode = j.mode; })
      .catch(function () {})
      .then(checkAws);
  });

  // ---- offline queue (IndexedDB): only used when the connection itself is gone ----
  function openDb() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () {
        req.result.createObjectStore('queue', { keyPath: 'localId', autoIncrement: true });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }

  function queueAdd(record) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction('queue', 'readwrite');
        tx.objectStore('queue').add(record);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
      });
    });
  }

  function queueAll() {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var req = db.transaction('queue').objectStore('queue').getAll();
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      });
    });
  }

  function queueDelete(localId) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction('queue', 'readwrite');
        tx.objectStore('queue').delete(localId);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
      });
    });
  }

  function renderPending() {
    return queueAll().then(function (items) {
      pendingEl.textContent = items.length ? items.length + ' saved on this device, waiting to send' : '';
    }).catch(function () {});
  }

  function flushQueue() {
    return queueAll().then(function (items) {
      return items.reduce(function (chain, item) {
        return chain.then(function () {
          var localId = item.localId;
          var record = Object.assign({}, item);
          delete record.localId;
          return postJson('/capture', record)
            .then(function (r) { if (r.ok) return queueDelete(localId); })
            .catch(function () {});
        });
      }, Promise.resolve());
    }).then(renderPending).catch(function () {});
  }

  // ---- save ----
  function saveFailover(fields) {
    var body = Object.assign({}, fields, { aws_down: 1 });
    return postJson('/capture', body)
      .then(function (r) {
        if (!r.ok) throw new Error('capture ' + r.status);
        return r.json().then(function (j) {
          result.textContent = 'Saved to failover store (NYPD stand-in). Record ' + j.id + ' (' + j.captureSource + ').';
          form.reset();
        });
      })
      .catch(function () {
        return queueAdd(body).then(function () {
          result.textContent = 'No connection. Saved on this device and will send when back online.';
          form.reset();
          return renderPending();
        });
      });
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var fields = {};
    new FormData(form).forEach(function (v, k) { if (v !== '') fields[k] = v; });
    fields.savedAt = new Date().toISOString();
    result.textContent = 'Saving...';

    // Only the outage path takes reports here. If AWS came back, send the officer to RMS.
    checkAws().then(function () {
      if (awsUp) {
        result.textContent = 'Mark43 is up. Enter this report in Mark43 RMS instead.';
        return;
      }
      return saveFailover(fields);
    });
  });

  window.addEventListener('online', function () { checkAws(); flushQueue(); });
  window.addEventListener('offline', renderStatus);

  fetch('/mode')
    .then(function (r) { return r.json(); })
    .then(function (j) { mode = j.mode; })
    .catch(function () {})
    .then(function () { return checkAws(); });
  setInterval(checkAws, 3000);

  renderPending();
  flushQueue();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(function () {});
  }
})();
</script>
</body>
</html>
`;

const SERVICE_WORKER = `// Caches the capture page shell so it opens with no network.
const CACHE = 'failover-shell-v1';
const SHELL = ['/capture', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (!SHELL.includes(url.pathname)) return;
  event.respondWith(caches.match(event.request).then((hit) => hit || fetch(event.request)));
});
`;

const MANIFEST = JSON.stringify({
  name: 'Failover capture (demo)',
  short_name: 'Failover',
  start_url: '/capture',
  scope: '/',
  display: 'standalone',
  background_color: '#ffffff',
  theme_color: '#f0a040',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
  ],
});

// Raster icons: Chrome's install check wants PNG icons at 192 and 512 pixels.
const ICON_192 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAIAAADdvvtQAAAB6klEQVR4nO3SQQkAIADAQKMZ1YhGsIN7iHBwAfbY2GvCtfG8gK8ZiMRAJAYiMRCJgUgMRGIgEgORGIjEQCQGIjEQiYFIDERiIBIDkRiIxEAkBiIxEImBSAxEYiASA5EYiMRAJAYiMRCJgUgMRGIgEgORGIjEQCQGIjEQiYFIDERiIBIDkRiIxEAkBiIxEImBSAxEYiASA5EYiMRAJAYiMRCJgUgMRGIgEgORGIjEQCQGIjEQiYFIDERiIBIDkRiIxEAkBiIxEImBSAxEYiASA5EYiMRAJAYiMRCJgUgMRGIgEgORGIjEQCQGIjEQiYFIDERiIBIDkRiIxEAkBiIxEImBSAxEYiASA5EYiMRAJAYiMRCJgUgMRGIgEgORGIjEQCQGIjEQiYFIDERiIBIDkRiIxEAkBiIxEImBSAxEYiASA5EYiMRAJAYiMRCJgUgMRGIgEgORGIjEQCQGIjEQiYFIDERiIBIDkRiIxEAkBiIxEImBSAxEYiASA5EYiMRAJAYiMRCJgUgMRGIgEgORGIjEQCQGIjEQiYFIDERiIBIDkRiIxEAkBiIxEImBSAxEYiASA5EYiMRAJAYiMRCJgUgMRGIgEgORGIjEQCQGIjEQiYFIDERiIBIDkRiIxEAkBiIxEImBSAxEcgB8rg9MuZyFDgAAAABJRU5ErkJggg==', 'base64');
const ICON_512 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAIAAAB7GkOtAAAHIElEQVR4nO3VMQ0AMAzAsEIb1EEchMHoEUsGkC/z7gEgaNYLAFhhAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABBlAABRBgAQZQAAUQYAEGUAAFEGABD1ATARbMFF/JP0AAAAAElFTkSuQmCC', 'base64');

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" rx="16" fill="#f0a040"/><text x="48" y="66" font-size="56" text-anchor="middle" font-family="sans-serif" fill="#222">F</text></svg>`;

// ---------------------------------------------------------------------------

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

    // Static pieces of the installable capture page.
    if (req.method === 'GET' && req.url === '/capture') {
      return sendText(res, 200, 'text/html; charset=utf-8', CAPTURE_PAGE);
    }
    if (req.method === 'GET' && req.url === '/sw.js') {
      return sendText(res, 200, 'text/javascript; charset=utf-8', SERVICE_WORKER);
    }
    if (req.method === 'GET' && req.url === '/manifest.webmanifest') {
      return sendText(res, 200, 'application/manifest+json', MANIFEST);
    }
    if (req.method === 'GET' && req.url === '/icon.svg') {
      return sendText(res, 200, 'image/svg+xml', ICON);
    }
    if (req.method === 'GET' && (req.url === '/icon-192.png' || req.url === '/icon-512.png')) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(req.url === '/icon-192.png' ? ICON_192 : ICON_512);
    }

    if (req.url === '/mode' && req.method === 'GET') {
      return send(res, 200, { mode: demoMode });
    }
    if (req.url === '/mode' && req.method === 'POST') {
      if (!isSameSite(req)) return send(res, 403, { error: 'cross-site request refused' });
      let body;
      try {
        body = JSON.parse((await readBody(req)) || '{}');
      } catch {
        return send(res, 400, { error: 'body must be JSON' });
      }
      if (!MODES.includes(body.mode)) return send(res, 400, { error: 'mode must be outage or normal' });
      demoMode = body.mode;
      return send(res, 200, { mode: demoMode });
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

    // Fail-over mode signal (demo stand-in for the fail-over controller). Up in normal mode, down in outage mode.
    if (req.url === '/aws/health' && req.method === 'GET') {
      return demoMode === 'outage'
        ? send(res, 503, { ok: false, service: 'mark43-aws (demo)' })
        : send(res, 200, { ok: true, service: 'mark43-aws (demo)' });
    }
    // Both POST routes share the same read and store steps.
    const isButton = req.method === 'POST' && req.url === '/';
    const isCapture = req.method === 'POST' && req.url === '/capture';
    if (!isButton && !isCapture) {
      return send(res, 405, { error: 'POST / or POST /capture only' });
    }
    if (isCapture) {
      // The page holds no secret, so only same-site requests are accepted.
      if (!isSameSite(req)) return send(res, 403, { error: 'cross-site request refused' });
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
      // The page sends flat form fields plus aws_down (set from the demo mode at save time).
      // Wrap them in the same shape the button uses. The server makes the reference.
      const { reportId, reportingEventNumber, aws_down, capture_source, ...fields } = body || {};
      body = {
        reportId: null,
        aws_down: aws_down === 0 ? 0 : 1,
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
